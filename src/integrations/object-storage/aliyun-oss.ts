/* eslint-disable @typescript-eslint/no-explicit-any */
import OSS from 'ali-oss';
import { addAbortSignal, type Readable } from 'node:stream';
import { waitForAbort } from '../../lib/work-gate.js';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoragePort, StoredObject, ObjectMetadata, SignedObjectOptions, UploadedPart, SignedUpload } from '../../modules/storage/port.js';

export interface AliyunOssConfig {
  region: string;
  endpoint: string;
  publicEndpoint?: string;
  bucket: string;
  accessKeyId: string;
  accessKeySecret: string;
  secure: boolean;
  timeoutMs: number;
  keyPrefix?: string;
  maxBytes: number;
}

function objectKey(prefix: string|undefined, key: string): string {
  const clean=key.replace(/^\/+/, '');
  return prefix ? `${prefix.replace(/\/+$/,'')}/${clean}` : clean;
}

function invalidHeader(value:string,space=false):boolean {
  for(const char of value){const code=char.charCodeAt(0);if(code<=(space?32:31)||code===127)return true;}
  return false;
}
function ossVersion(value:string|undefined):string|undefined {
  if(!value?.startsWith('oss-version:'))return;
  const version=value.slice('oss-version:'.length);
  if(!version||version.length>1024||invalidHeader(version,true))throw new Error('STORAGE_VERSION_INVALID');
  return version;
}
/** HEAD stores etag:<value>; older direct PUTs stored the provider ETag itself. */
function strongEtag(version: string): string {
  const value = version.startsWith('etag:') ? version.slice('etag:'.length) : version;
  const tag = value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  if (!tag || tag.length > 1024 || invalidHeader(tag, true) || /[",*]/u.test(tag)) throw new Error('STORAGE_VERSION_INVALID');
  return `"${tag}"`;
}
const singlePartMaxBytes=5*1024*1024*1024;
function uploadError(code:string,cause?:unknown):Error & {code:string} {
  return Object.assign(new Error(code,{cause}),{code});
}
function missingUpload(error:unknown):boolean {
  return typeof error==='object'&&error!==null&&'code' in error&&error.code==='NoSuchUpload';
}
function uploadId(value:unknown,code='STORAGE_UPLOAD_ARGUMENT_INVALID'):string {
  if(typeof value!=='string'||!value||value.length>1024||invalidHeader(value,true))throw uploadError(code);
  return value;
}
function uploadSession(value:unknown,code='STORAGE_UPLOAD_ARGUMENT_INVALID'):string {
  if(typeof value!=='string'||!/^[A-Za-z0-9_-]{1,128}$/u.test(value))throw uploadError(code);
  return value;
}
function partEtag(value:unknown):string {
  if(typeof value!=='string'||!/^(?:"[a-fA-F0-9]{32}"|[a-fA-F0-9]{32})$/u.test(value))throw uploadError('UPLOAD_PARTS_INVALID');
  return value;
}
function uploadContentType(value:string):void {
  if(invalidHeader(value)||!/^[-\w!#$&^.+]+\/[-\w!#$&^.+]+$/u.test(value))throw uploadError('STORAGE_UPLOAD_ARGUMENT_INVALID');
}

/** Generic Aliyun OSS adapter. It deliberately exposes the same port as local/S3 storage. */
export class AliyunOssStorageAdapter implements StoragePort {
  private readonly client:any;
  private readonly signer:any;
  private readonly controlTimeoutMs:number;
  constructor(readonly config:AliyunOssConfig){
    const options={region:config.region,bucket:config.bucket,accessKeyId:config.accessKeyId,accessKeySecret:config.accessKeySecret,secure:config.secure,timeout:config.timeoutMs};
    this.client=new OSS({...options,endpoint:config.endpoint});
    // ali-oss 6.x forwards per-request ctx and uses urllib 2.x. Its
    // beforeRequest hook can pass the signal to Node's actual HTTP request.
    const httpClient = this.client.urllib;
    this.client.urllib = {
      request: (url: string, options: { ctx?: unknown }) => {
        const signal = options.ctx;
        if (!(signal instanceof AbortSignal)) return httpClient.request(url, options);
        signal.throwIfAborted();
        return httpClient.request(url, {
          ...options,
          beforeRequest: (request: { signal?: AbortSignal }) => { request.signal = signal; },
        });
      },
    };
    this.signer=new OSS({...options,endpoint:config.publicEndpoint??config.endpoint});
    this.controlTimeoutMs=Math.min(config.timeoutMs,10000);
  }
  private async stage(key:string,input:Readable,mime:string,maxBytes:number){const directory=await mkdtemp(join(tmpdir(),'huahuo-oss-'));const {LocalStorageAdapter}=await import('../../modules/storage/port.js');const local=new LocalStorageAdapter(directory);try{return {directory,local,meta:await local.put(key,input,mime,Math.min(maxBytes,this.config.maxBytes))};}catch(error){await rm(directory,{recursive:true,force:true});throw error;}}
  async put(key:string,input:Readable,mime:string,maxBytes:number):Promise<StoredObject>{const staged=await this.stage(key,input,mime,maxBytes);try{const result=await this.client.put(objectKey(this.config.keyPrefix,key),`${staged.directory}/${key}`,{mime});return {...staged.meta,version:String(result?.res?.headers?.etag??result?.etag??key)};}finally{await rm(staged.directory,{recursive:true,force:true});}}
  async stat(key:string,mime:string):Promise<StoredObject>{const stagedDir=await mkdtemp(join(tmpdir(),'huahuo-oss-stat-'));const {LocalStorageAdapter}=await import('../../modules/storage/port.js');const local=new LocalStorageAdapter(stagedDir);try{const result=await this.client.getStream(objectKey(this.config.keyPrefix,key));const meta=await local.put(key,result.stream,mime,this.config.maxBytes);return {...meta,version:String(result?.res?.headers?.etag??key)};}finally{await rm(stagedDir,{recursive:true,force:true});}}
  /** Confirm OSS response metadata only. This does not inspect bytes, hash or media format. */
  async head(key:string):Promise<ObjectMetadata>{
    const result=await this.client.head(objectKey(this.config.keyPrefix,key),{timeout:this.controlTimeoutMs});
    const headers=result?.res?.headers;
    if(result?.status!==200||!headers)throw new Error('STORAGE_METADATA_INVALID');
    const length=headers['content-length'], type=headers['content-type'], etag=headers.etag, version=headers['x-oss-version-id'], session=headers['x-oss-meta-upload-session'];
    if(typeof length!=='string'||!/^\d+$/u.test(length)||!Number.isSafeInteger(Number(length))||Number(length)<0)throw new Error('STORAGE_METADATA_INVALID');
    if(typeof type!=='string'||invalidHeader(type)||!/^[-\w!#$&^.+]+\/[-\w!#$&^.+]+(?:\s*;[^\r\n]*)?$/u.test(type))throw new Error('STORAGE_METADATA_INVALID');
    if(typeof etag!=='string'||!etag.trim()||etag.length>1024||invalidHeader(etag,true))throw new Error('STORAGE_METADATA_INVALID');
    if(version!==undefined&&(typeof version!=='string'||!version||version.length>1024||invalidHeader(version,true)))throw new Error('STORAGE_METADATA_INVALID');
    return {bytes:Number(length),contentType:type.split(';',1)[0]!.trim().toLowerCase(),etag,version:version&&version!=='null'?`oss-version:${version}`:`etag:${etag}`,...(session===undefined?{}:{uploadSessionId:uploadSession(session,'STORAGE_METADATA_INVALID')})};
  }
  async imageDimensions(key:string, version:string, signal?:AbortSignal) {
    signal?.throwIfAborted();
    const versionId=ossVersion(version);
    const result=await this.client.get(objectKey(this.config.keyPrefix,key),{
      process:'image/info', timeout:this.controlTimeoutMs, ctx:signal,
      ...(versionId ? {versionId} : version===key ? {} : {headers:{'If-Match':strongEtag(version)}}),
    });
    signal?.throwIfAborted();
    const info=JSON.parse(result.content.toString('utf8'));
    const width=Number(info.ImageWidth?.value),height=Number(info.ImageHeight?.value);
    if(!Number.isSafeInteger(width)||width<1||!Number.isSafeInteger(height)||height<1)
      throw new Error('STORAGE_METADATA_INVALID');
    return {width,height};
  }
  async read(key: string, range?: { start: number; end: number }, version?: string, signal?: AbortSignal): Promise<Readable> {
    signal?.throwIfAborted();
    const name = objectKey(this.config.keyPrefix, key);
    const versionId = ossVersion(version);
    // Legacy put/stat used the key itself when OSS supplied no ETag.
    const etag = version !== undefined && version !== key && !versionId ? strongEtag(version) : undefined;
    const pending = this.client.getStream(name, {
      headers: { ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}), ...(etag ? { 'If-Match': etag } : {}) },
      ...(versionId ? { subres: { versionId } } : {}),
      ...(signal ? { ctx: signal } : {}),
    }) as Promise<{ stream: Readable; res: { headers: Record<string, string> } }>;
    // Also dispose a late response if the SDK is between retries or has
    // already received headers when cancellation wins the race.
    const checked = pending.then(result => {
      if (signal?.aborted) {
        result.stream.destroy();
        signal.throwIfAborted();
      }
      return result;
    });
    const result = signal ? await waitForAbort(checked, signal) : await checked;
    const stream = result.stream as Readable;
    if (versionId && result.res.headers['x-oss-version-id'] !== versionId) {
      stream.destroy();
      throw new Error('STORAGE_VERSION_MISMATCH');
    }
    if (signal?.aborted) {
      stream.destroy();
      signal.throwIfAborted();
    }
    return signal ? addAbortSignal(signal, stream) : stream;
  }
  async remove(key:string,version?:string):Promise<void>{const versionId=ossVersion(version);await this.client.delete(objectKey(this.config.keyPrefix,key),{...(versionId?{versionId}:{}),timeout:this.controlTimeoutMs});}
  async deleteMulti(keys:string[]):Promise<void>{if(keys.length===0)return;for(let i=0;i<keys.length;i+=1000)await this.client.deleteMulti(keys.slice(i,i+1000).map(key=>objectKey(this.config.keyPrefix,key)),{quiet:true});}
  async removeMany(keys:string[]):Promise<void>{await this.deleteMulti(keys);}
  objectUrl(key: string): string {
    return this.signer.generateObjectUrl(objectKey(this.config.keyPrefix, key));
  }
  async putBuffer(key: string, bytes: Buffer, mime: string, contentDisposition: string, immutable = false) {
    await this.client.put(objectKey(this.config.keyPrefix, key), bytes, {
      mime,
      timeout: this.controlTimeoutMs,
      headers: { 'Content-Disposition': contentDisposition, ...(immutable && { 'x-oss-forbid-overwrite': 'true' }) },
    });
  }
  async beginMultipart(key: string, mime: string, disposition: string): Promise<string> {
    const result = await this.client.initMultipartUpload(objectKey(this.config.keyPrefix, key), {
      mime, headers: { 'Content-Disposition': disposition }, timeout: this.controlTimeoutMs,
    });
    return uploadId(result?.uploadId, 'STORAGE_UPLOAD_RESPONSE_INVALID');
  }
  async putPart(key: string, remoteUploadId: string, number: number, bytes: Buffer): Promise<string> {
    const part = await this.client.uploadPart(objectKey(this.config.keyPrefix, key), uploadId(remoteUploadId),
      number, bytes, 0, bytes.length, { timeout: this.config.timeoutMs });
    return partEtag(part?.etag);
  }
  async finishMultipart(key: string, remoteUploadId: string, etags: string[]): Promise<void> {
    const parts = etags.map((etag, index) => ({ number: index + 1, etag: partEtag(etag) }));
    await this.client.completeMultipartUpload(objectKey(this.config.keyPrefix, key), uploadId(remoteUploadId), parts, {
      headers: { 'x-oss-forbid-overwrite': 'true' }, timeout: this.controlTimeoutMs,
    });
  }
  /** Only the Server can initiate or publish an upload. The client receives a part-1 PUT capability. */
  async beginUpload(key:string,contentType:string,uploadSessionId:string):Promise<string>{
    uploadContentType(contentType);
    const result=await this.client.initMultipartUpload(objectKey(this.config.keyPrefix,key),{
      mime:contentType,meta:{'upload-session':uploadSession(uploadSessionId)},headers:{'x-oss-forbid-overwrite':'true'},timeout:this.controlTimeoutMs,
    });
    return uploadId(result?.uploadId,'STORAGE_UPLOAD_RESPONSE_INVALID');
  }
  async signUploadPart(key:string,remoteUploadId:string,contentType:string,bytes:number,expiresSeconds:number):Promise<SignedUpload>{
    uploadContentType(contentType);
    if(!Number.isSafeInteger(bytes)||bytes<1||bytes>Math.min(singlePartMaxBytes,this.config.maxBytes)||!Number.isSafeInteger(expiresSeconds)||expiresSeconds<1||expiresSeconds>7*24*3600)throw uploadError('STORAGE_UPLOAD_ARGUMENT_INVALID');
    const headers={'Content-Type':contentType,'Content-Length':String(bytes)};
    const queries={uploadId:uploadId(remoteUploadId),partNumber:1};
    const url=await this.signer.signatureUrlV4('PUT',expiresSeconds,{headers,queries},objectKey(this.config.keyPrefix,key),['content-length']);
    return {url,headers};
  }
  /** Stream a generated file in one PUT without a second local copy or multipart state. */
  async putFile(key:string,path:string,contentType:string,uploadSessionId:string):Promise<void>{
    uploadContentType(contentType);
    const session=uploadSession(uploadSessionId),file=await lstat(path);
    if(!file.isFile()||file.size<1||file.size>Math.min(singlePartMaxBytes,this.config.maxBytes))throw uploadError('STORAGE_UPLOAD_ARGUMENT_INVALID');
    await this.client.put(objectKey(this.config.keyPrefix,key),path,{mime:contentType,
      meta:{'upload-session':session},headers:{'x-oss-forbid-overwrite':'true'},timeout:this.config.timeoutMs});
  }
  async inspectUploadPart(key:string,remoteUploadId:string):Promise<UploadedPart>{
    let result;
    try{result=await this.client.listParts(objectKey(this.config.keyPrefix,key),uploadId(remoteUploadId),{'max-parts':2},{timeout:this.controlTimeoutMs});}
    catch(error){if(missingUpload(error))throw uploadError('STORAGE_UPLOAD_NOT_FOUND',error);throw error;}
    const parts=Array.isArray(result?.parts)?result.parts:result?.parts?[result.parts]:[];
    if(result?.isTruncated!=='false')throw uploadError('UPLOAD_PARTS_INVALID');
    if(parts.length===0)throw uploadError('UPLOAD_PART_MISSING');
    if(parts.length!==1)throw uploadError('UPLOAD_PARTS_INVALID');
    const part=parts[0],size=String(part?.Size);
    if(String(part?.PartNumber)!=='1'||!/^\d+$/u.test(size)||!Number.isSafeInteger(Number(size))||Number(size)<1||Number(size)>singlePartMaxBytes)throw uploadError('UPLOAD_PARTS_INVALID');
    // A sole part is also the last part: OSS permits it to be smaller than 100 KB.
    return {bytes:Number(size),etag:partEtag(part?.ETag)};
  }
  async completeUpload(key:string,remoteUploadId:string,etag:string):Promise<void>{
    try{await this.client.completeMultipartUpload(objectKey(this.config.keyPrefix,key),uploadId(remoteUploadId),[{number:1,etag:partEtag(etag)}],{headers:{'x-oss-forbid-overwrite':'true'},timeout:this.controlTimeoutMs});}
    catch(error){if(missingUpload(error))throw uploadError('STORAGE_UPLOAD_NOT_FOUND',error);throw error;}
  }
  async abortUpload(key:string,remoteUploadId:string):Promise<'aborted'|'missing'>{
    try{await this.client.abortMultipartUpload(objectKey(this.config.keyPrefix,key),uploadId(remoteUploadId),{timeout:this.controlTimeoutMs});return 'aborted';}
    catch(error){if(missingUpload(error))return 'missing';throw error;}
  }
  signUrl(key:string, expiresSeconds=900, options:SignedObjectOptions={}):Promise<string>{
    const queries:Record<string,string>={};
    if(options.jpegCrop){
      const {x,y,width,height}=options.jpegCrop;
      if(options.thumbnail||![x,y,width,height].every(Number.isSafeInteger)||x<0||y<0||width<1||height<1||
        x+width>30000||y+height>30000)throw new Error('STORAGE_CROP_INVALID');
      // Native-resolution JPEG tiles avoid shipping multi-MiB PNG crops to the vision downloader.
      queries['x-oss-process']=`image/crop,x_${x},y_${y},w_${width},h_${height}/format,jpg/quality,Q_95`;
    }
    if(options.thumbnail)queries['x-oss-process']='image/resize,m_lfit,w_512,h_512,limit_1';
    for(const [name,value] of [['response-content-disposition',options.contentDisposition],['response-content-encoding',options.contentEncoding]] as const){
      if(value!==undefined){if(!value||invalidHeader(value))throw new Error('STORAGE_RESPONSE_HEADER_INVALID');queries[name]=value;}
    }
    const versionId=ossVersion(options.version);if(versionId)queries.versionId=versionId;
    return this.signer.signatureUrlV4('GET',expiresSeconds,{queries},objectKey(this.config.keyPrefix,key));
  }
}

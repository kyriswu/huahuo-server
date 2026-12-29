import { constants, promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, Readable } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import type { AppConfig } from '../../config/config.js';
import { AliyunOssStorageAdapter } from '../../integrations/object-storage/aliyun-oss.js';
export interface StoredObject { bytes:number; sha256:string; contentType:string; version:string; }
export interface ObjectMetadata { bytes:number; contentType:string; version:string; etag?:string; uploadSessionId?:string; }
export interface UploadedPart { bytes:number; etag:string; }
export interface SignedUpload { url:string; headers:Record<string,string>; }
export interface ImageCrop { x:number; y:number; width:number; height:number; }
export interface SignedObjectOptions { jpegCrop?:ImageCrop; contentDisposition?:string; contentEncoding?:string; version?:string; thumbnail?:boolean; }
export interface StoragePort {
 put(key:string,input:Readable,contentType:string,maxBytes:number):Promise<StoredObject>;
 stat(key:string,contentType:string):Promise<StoredObject>;
 imageDimensions?(key:string, version:string, signal?:AbortSignal):Promise<{width:number;height:number}>;
 head?(key:string):Promise<ObjectMetadata>;
 read(key:string,range?:{start:number;end:number},version?:string,signal?:AbortSignal):Promise<Readable>;
 remove(key:string,version?:string):Promise<void>;
 removeMany?(keys:string[]):Promise<void>;
 signUrl?(key:string, expiresSeconds?:number, options?:SignedObjectOptions):Promise<string> | string;
 beginUpload?(key:string,contentType:string,uploadSessionId:string):Promise<string>;
 putFile?(key:string,path:string,contentType:string,uploadSessionId:string):Promise<void>;
 signUploadPart?(key:string,remoteUploadId:string,contentType:string,bytes:number,expiresSeconds:number):Promise<SignedUpload>;
 inspectUploadPart?(key:string,remoteUploadId:string):Promise<UploadedPart>;
 completeUpload?(key:string,remoteUploadId:string,etag:string):Promise<void>;
 abortUpload?(key:string,remoteUploadId:string):Promise<'aborted'|'missing'>;
}
function safe(key:string){if(!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,511}$/.test(key)||key.includes('..')||key.includes('//')||key.startsWith('/')||key.endsWith('/'))throw new Error('STORAGE_KEY_INVALID');return key;}
async function hashFile(path:string):Promise<{bytes:number;sha256:string}>{
 const handle=await fs.open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const st=await handle.stat();if(!st.isFile())throw new Error('STORAGE_NOT_FILE');
 const hash=createHash('sha256');let bytes=0,position=0;const buffer=Buffer.allocUnsafe(1024*1024);
 while(true){const read=await handle.read(buffer,0,buffer.length,position);if(!read.bytesRead)break;hash.update(buffer.subarray(0,read.bytesRead));bytes+=read.bytesRead;position+=read.bytesRead;}
 return {bytes,sha256:hash.digest('hex')};
 }finally{await handle.close();}
}
/** Flat, generated keys only; root is application-owned and never exposed as an input. */
export class LocalStorageAdapter implements StoragePort {
 readonly root:string;
 constructor(root:string){this.root=resolve(root);}
 private async path(key:string){safe(key);await fs.mkdir(this.root,{recursive:true,mode:0o700});if((await fs.lstat(this.root)).isSymbolicLink())throw new Error('STORAGE_ROOT_SYMLINK');const target=`${this.root}/${key}`;await fs.mkdir(resolve(target,'..'),{recursive:true,mode:0o700});return target;}
 async put(key:string,input:Readable,contentType:string,maxBytes:number){
 const target=await this.path(key),temp=`${target}.${randomUUID()}.part`,hash=createHash('sha256');let bytes=0;const file=await fs.open(temp,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
 try{await pipeline(input,new Transform({transform(chunk,_encoding,done){bytes+=chunk.length;if(bytes>maxBytes){done(new Error('UPLOAD_TOO_LARGE'));return;}hash.update(chunk);done(null,chunk);}}),file.createWriteStream({autoClose:true}),{signal:AbortSignal.timeout(120000)});
 await file.close().catch(()=>undefined);const sync=await fs.open(temp,constants.O_RDONLY|constants.O_NOFOLLOW);await sync.sync().catch(()=>undefined);await sync.close();
 // No overwrite is allowed. Hard-link publishes the completed inode atomically, then removes the temporary name.
 await fs.link(temp,target);await fs.unlink(temp);return {bytes,sha256:hash.digest('hex'),contentType,version:key};
 }catch(e){await file.close().catch(()=>undefined);await fs.unlink(temp).catch(()=>undefined);throw e;}
 }
 async stat(key:string,contentType:string){return {...await hashFile(await this.path(key)),contentType,version:key};}
 async read(key:string,range?:{start:number;end:number}){const file=await fs.open(await this.path(key),constants.O_RDONLY|constants.O_NOFOLLOW);if(!(await file.stat()).isFile()){await file.close();throw new Error('STORAGE_NOT_FILE');}return file.createReadStream(range?{start:range.start,end:range.end}:{});}
 async remove(key:string){await fs.unlink(await this.path(key)).catch(e=>{if(e.code!=='ENOENT')throw e;});}
 async removeMany(keys:string[]){for(const key of keys)await this.remove(key);}
}
/** S3 path-style API, SigV4 via pinned AWS SDK. Uses bounded disk staging, never whole-object RAM buffering. */
export class S3StorageAdapter implements StoragePort {
 readonly client:S3Client;
 constructor(readonly config:NonNullable<AppConfig['storageS3']>){this.client=new S3Client({endpoint:config.endpoint,region:config.region,forcePathStyle:true,credentials:{accessKeyId:config.accessKeyId,secretAccessKey:config.secretAccessKey},maxAttempts:2});}
 private key(key:string){return `huahuo/${safe(key)}`;}
 async put(key:string,input:Readable,mime:string,maxBytes:number){const directory=await fs.mkdtemp(`${tmpdir()}/huahuo-s3-`);const local=new LocalStorageAdapter(directory);
 try{const meta=await local.put(key,input,mime,maxBytes);const result=await this.client.send(new PutObjectCommand({Bucket:this.config.bucket,Key:this.key(key),Body:await local.read(key),ContentLength:meta.bytes,ContentType:meta.contentType,IfNoneMatch:'*',Metadata:{sha256:meta.sha256}}),{abortSignal:AbortSignal.timeout(120000)});return {...meta,version:result.VersionId??result.ETag??key};}finally{await fs.rm(directory,{recursive:true,force:true});}}
 async stat(key:string,mime:string){const directory=await fs.mkdtemp(`${tmpdir()}/huahuo-s3-`);try{const object=await this.client.send(new GetObjectCommand({Bucket:this.config.bucket,Key:this.key(key)}),{abortSignal:AbortSignal.timeout(120000)});const local=new LocalStorageAdapter(directory);const meta=await local.put(key,object.Body as Readable,mime,this.config.maxBytes);return {...meta,version:object.VersionId??object.ETag??key};}finally{await fs.rm(directory,{recursive:true,force:true});}}
 async read(key:string,range?:{start:number;end:number},version?:string,signal?:AbortSignal){
  const timeout=AbortSignal.timeout(120000);
  const result=await this.client.send(new GetObjectCommand({Bucket:this.config.bucket,Key:this.key(key),...(version&&!version.startsWith('"')&&version!==key?{VersionId:version}:{}),...(range?{Range:`bytes=${range.start}-${range.end}`}:{})}),
   {abortSignal:signal?AbortSignal.any([timeout,signal]):timeout});
  return result.Body as Readable;
 }
 async remove(key:string,version?:string){await this.client.send(new DeleteObjectCommand({Bucket:this.config.bucket,Key:this.key(key),...(version&&!version.startsWith('"')&&version!==key?{VersionId:version}:{})}),{abortSignal:AbortSignal.timeout(3000)});}
 async removeMany(keys:string[]){for(let i=0;i<keys.length;i+=1000)await this.client.send(new DeleteObjectsCommand({Bucket:this.config.bucket,Delete:{Objects:keys.slice(i,i+1000).map(Key=>({Key:this.key(Key)})),Quiet:true}}),{abortSignal:AbortSignal.timeout(3000)});}
}
export function storageFor(config:AppConfig):StoragePort {if(config.storageDriver==='local')return new LocalStorageAdapter(config.storageLocalRoot);if(config.storageDriver==='s3')return new S3StorageAdapter(config.storageS3!);return new AliyunOssStorageAdapter(config.storageAliyunOss!);}

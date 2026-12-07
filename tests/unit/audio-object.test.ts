import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { audioObjectLink, prepareAudioObject } from '../../src/modules/tasks/audio-object.js';
import type { ObjectMetadata, StoragePort } from '../../src/modules/storage/port.js';

const wav = Buffer.alloc(84);
wav.write('RIFF'); wav.writeUInt32LE(76,4); wav.write('WAVEfmt ',8); wav.writeUInt32LE(16,16);
wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22); wav.writeUInt32LE(16000,24);
wav.writeUInt32LE(32000,28); wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34); wav.write('data',36); wav.writeUInt32LE(40,40);
const input = () => ({ requestId: randomUUID(), videoUrl:'https://video.example.test/a.mp4' });
const signal = () => new AbortController().signal;
function fixture() {
  const objects = new Map<string,ObjectMetadata>(), paths:string[]=[];
  const convert = vi.fn(async (_url:string,path:string) => {paths.push(path);await writeFile(path,wav,{mode:0o600});});
  const storage:StoragePort = {
    put:async()=>{throw Error('UNUSED');}, stat:async()=>{throw Error('UNUSED');}, remove:async()=>undefined,
    read:async()=>Readable.from([wav]),
    head:async key=>{const object=objects.get(key);if(!object)throw Object.assign(Error('missing'),{code:'NoSuchKey'});return object;},
    putFile:vi.fn(async(key,path,mime,requestId)=>{
      expect(await readFile(path)).toEqual(wav);
      objects.set(key,{bytes:wav.length,contentType:mime,version:'etag:fixture',etag:'fixture',uploadSessionId:requestId});
    }),
    signUrl:vi.fn(async()=> 'https://oss.example.test/generated.wav?signed=fixture'),
  };
  return {objects,paths,convert,storage};
}

it('returns only the uploaded file and lets the caller sign it, cleaning all local output',async()=>{
  const f=fixture(), request=input();
  const result=await prepareAudioObject(request,f.storage,signal(),f.convert);
  expect(result).toEqual({objectKey:`audio-extractions/${request.requestId}.wav`,version:'etag:fixture',mimeType:'audio/wav',sizeBytes:wav.length});
  expect(f.convert).toHaveBeenCalledOnce();
  for(const path of f.paths)await expect(readFile(path)).rejects.toMatchObject({code:'ENOENT'});
  expect(await audioObjectLink(result,f.storage)).toMatchObject({...result,url:expect.stringContaining('https://oss.example.test/'),expiresAt:expect.any(String)});
  expect(f.storage.signUrl).toHaveBeenCalledWith(result.objectKey,900,{version:'etag:fixture',contentEncoding:'identity'});
});

it('recovers a lost successful PUT response and reuses the immutable object without another conversion',async()=>{
  const f=fixture(),request=input(),put=f.storage.putFile!;
  f.storage.putFile=vi.fn(async(key:string,path:string,mime:string,requestId:string)=>{await put(key,path,mime,requestId);throw Error('FIXTURE_PUT_RESPONSE_LOST');});
  const first=await prepareAudioObject(request,f.storage,signal(),f.convert);
  expect(await prepareAudioObject(request,f.storage,signal(),f.convert)).toEqual(first);
  expect(f.convert).toHaveBeenCalledOnce();expect(f.storage.putFile).toHaveBeenCalledOnce();
  await expect(prepareAudioObject({...request,videoUrl:'https://video.example.test/other.mp4'},f.storage,signal(),f.convert))
    .rejects.toThrow('AUDIO_OBJECT_IDENTITY_MISMATCH');
});

it('cleans local files on upload failure and refuses conflicting existing objects',async()=>{
  const f=fixture(),request=input();
  f.storage.putFile=vi.fn(async()=>{throw Error('FIXTURE_UPLOAD_UNAVAILABLE');});
  await expect(prepareAudioObject(request,f.storage,signal(),f.convert)).rejects.toThrow('FIXTURE_UPLOAD_UNAVAILABLE');
  for(const path of f.paths)await expect(readFile(path)).rejects.toMatchObject({code:'ENOENT'});
  f.objects.set(`audio-extractions/${request.requestId}.wav`,{bytes:wav.length,contentType:'audio/wav',version:'etag:other',uploadSessionId:randomUUID()});
  await expect(prepareAudioObject(request,f.storage,signal(),f.convert)).rejects.toThrow('AUDIO_OBJECT_IDENTITY_MISMATCH');
  expect(f.convert).toHaveBeenCalledOnce();
});

it.each(['file:///etc/passwd','https://user:password@example.test/a.mp4','not-a-url'])('rejects invalid video inputs before conversion: %s',async videoUrl=>{
  const f=fixture();
  await expect(prepareAudioObject({...input(),videoUrl},f.storage,signal(),f.convert)).rejects.toThrow('VIDEO_DOWNLOAD_URL_INVALID');
  expect(f.convert).not.toHaveBeenCalled();expect(f.storage.putFile).not.toHaveBeenCalled();
});

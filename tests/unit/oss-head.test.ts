import OSS from 'ali-oss';
import { Readable, PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { buffer } from 'node:stream/consumers';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AliyunOssStorageAdapter } from '../../src/integrations/object-storage/aliyun-oss.js';
import { MockOssStorageAdapter, testOssConfig } from '../support/oss-upload.js';

afterEach(() => vi.restoreAllMocks());

it.each(['headers', 'body'] as const)('aborts the actual HTTP connection when an OSS read is cancelled during %s', async stage => {
  let entered!: () => void;
  const received = new Promise<void>(resolve => { entered = resolve; });
  let disconnected!: () => void;
  const closed = new Promise<void>(resolve => { disconnected = resolve; });
  const server = createServer((_req, res) => {
    res.once('close', disconnected);
    if (stage === 'body') res.writeHead(206, { 'Content-Length': '12', etag: '"fixture-etag"' }).write('partial');
    entered();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('FIXTURE_ADDRESS_REQUIRED');
  // Keep the real SDK and urllib transport. Redirect only the test transport to loopback.
  const urllib = new OSS(testOssConfig).urllib;
  const original = urllib.request.bind(urllib);
  vi.spyOn(urllib, 'request').mockImplementation((_url: unknown, options: unknown) =>
    original('http://127.0.0.1:' + address.port + '/fixture', options));
  const controller = new AbortController();
  const storage = new AliyunOssStorageAdapter({ ...testOssConfig, timeoutMs: 30_000 });
  try {
    const read = storage.read('resource-id', { start: 0, end: 11 }, 'etag:"fixture-etag"', controller.signal)
      .then(stream => buffer(stream));
    const rejected = expect(read).rejects.toThrow();
    const deadline = new AbortController();
    const bounded = <T,>(work: Promise<T>) => Promise.race([
      work,
      delay(2_000, undefined, { ref: false, signal: deadline.signal }).then(() => { throw new Error('FIXTURE_HTTP_TIMEOUT'); }),
    ]);
    try {
      await bounded(received);
      controller.abort(new Error('FIXTURE_CANCELLED'));
      await bounded(rejected);
      await bounded(closed);
    } finally {
      deadline.abort();
      controller.abort();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 10_000);

it('destroys a late SDK stream even when the transport does not honour cancellation', async () => {
  const controller = new AbortController();
  const stream = new PassThrough();
  let resolve!: (value: unknown) => void;
  vi.spyOn(OSS.prototype, 'getStream').mockImplementation(() => new Promise(done => { resolve = done; }));
  const storage = new AliyunOssStorageAdapter(testOssConfig);
  const rejected = expect(storage.read('resource-id', undefined, undefined, controller.signal)).rejects.toThrow('FIXTURE_CANCELLED');
  controller.abort(new Error('FIXTURE_CANCELLED'));
  await rejected;
  resolve({ stream, res: { headers: {} } });
  await new Promise<void>(done => setImmediate(done));
  expect(stream.destroyed).toBe(true);
});
const valid = { 'content-length': '13', 'content-type': 'text/plain; charset=utf-8', etag: '"fixture-etag"' };
function response(headers: Record<string, string | undefined>, status = 200) {
  return vi.spyOn(OSS.prototype, 'request').mockResolvedValue({ status, headers, res: { headers } });
}
it('confirms HEAD metadata without downloading or inspecting original bytes', async () => {
  const request = response(valid);
  const get = vi.spyOn(OSS.prototype, 'get').mockRejectedValue(new Error('GET_FORBIDDEN'));
  const getStream = vi.spyOn(OSS.prototype, 'getStream').mockRejectedValue(new Error('GET_FORBIDDEN'));
  expect(await new AliyunOssStorageAdapter(testOssConfig).head('resource-id')).toEqual({ bytes: 13, contentType: 'text/plain', etag: '"fixture-etag"', version: 'etag:"fixture-etag"' });
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'HEAD', object: 'uploads/resource-id' }));
  expect(get).not.toHaveBeenCalled(); expect(getStream).not.toHaveBeenCalled();
});
it('distinguishes an OSS version ID from an ETag', async () => {
  response({ ...valid, 'x-oss-version-id': 'real-object-version' });
  expect((await new AliyunOssStorageAdapter(testOssConfig).head('resource-id')).version).toBe('oss-version:real-object-version');
});
it.each([
  { version: 'oss-version:saved-version', query: 'saved-version', ifMatch: undefined },
  { version: 'etag:"fixture-etag"', query: null, ifMatch: '"fixture-etag"' },
  { version: '"fixture-etag"', query: null, ifMatch: '"fixture-etag"' },
])('pins the streamed SDK GET to the Resource version: $version', async ({ version, query, ifMatch }) => {
  const body = Readable.from(['chunk']);
  const request = vi.spyOn(new OSS(testOssConfig).urllib, 'request').mockImplementation(async (...args: unknown[]) => {
    const [url, params] = args as [string, { method: string; headers: Record<string, string> }];
    expect(params.method).toBe('GET');
    expect(new URL(url).pathname).toBe('/uploads/resource-id');
    expect(new URL(url).searchParams.get('versionId')).toBe(query);
    expect(params.headers['If-Match']).toBe(ifMatch);
    expect(params.headers.Range).toBe('bytes=0-4');
    return { status: 206, headers: { etag: '"fixture-etag"', 'x-oss-version-id': 'saved-version' }, res: body };
  });
  const storage = new AliyunOssStorageAdapter(testOssConfig);
  expect(await storage.read('resource-id', { start: 0, end: 4 }, version)).toBe(body);
  body.destroy();
  expect(request).toHaveBeenCalledOnce();
});
it('rejects broad ETag conditions and closes a stream with the wrong version', async () => {
  const body = Readable.from(['unexpected']);
  const request = vi.spyOn(OSS.prototype, 'request').mockResolvedValue({ status: 200, headers: { 'x-oss-version-id': 'other' }, res: body });
  const storage = new AliyunOssStorageAdapter(testOssConfig);
  for (const version of ['etag:*', 'etag:"a","b"', 'oss-version:']) {
    await expect(storage.read('resource-id', undefined, version)).rejects.toThrow('STORAGE_VERSION_INVALID');
  }
  await expect(storage.read('resource-id', undefined, 'oss-version:original')).rejects.toThrow('STORAGE_VERSION_MISMATCH');
  expect(body.destroyed).toBe(true);
  expect(request).toHaveBeenCalledOnce();
});
it('reads a legacy object whose missing ETag was recorded as the key', async () => {
  const body = Readable.from(['legacy']);
  const request = vi.spyOn(OSS.prototype, 'request').mockResolvedValue({ status: 200, headers: {}, res: body });
  const storage = new AliyunOssStorageAdapter(testOssConfig);
  expect(await storage.read('resource-id', undefined, 'resource-id')).toBe(body);
  const [params] = request.mock.calls[0]! as [{ method: string; headers: Record<string,string>; subres?: object }];
  expect(params.method).toBe('GET');
  expect(params.headers['If-Match']).toBeUndefined();
  expect(params.subres).toBeUndefined();
  body.destroy();
});
it.each([
  {key:'opaque-resource-id',mime:'application/json'},
  {key:'extraction.json.gz',mime:'application/json'},
  {key:'picture.bin',mime:'image/png'},
])('stores the supplied physical MIME through the real SDK, independent of the key extension: %s', async({key,mime})=>{
  const bytes=Buffer.from('fixture-file-bytes');
  // Preserve the real SDK's put/putStream/header/signature processing. Only the
  // final HTTP boundary is a substitute, so no OSS request can leave the test.
  const request=vi.spyOn(new OSS(testOssConfig).urllib,'request').mockImplementation(async(...args:unknown[])=>{
    const [url,params]=args as [string,{method:string;headers:Record<string,string>;stream:Readable}];
    expect(new URL(url).pathname).toBe(`/uploads/${key}`);
    expect(params.method).toBe('PUT');
    expect(params.headers['Content-Type']).toBe(mime);
    expect(params.headers['Content-Length']).toBe(String(bytes.length));
    const chunks:Buffer[]=[];
    for await(const chunk of params.stream)chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(bytes);
    const headers={etag:'"fixture-etag"'};
    return {status:200,headers,res:{status:200,headers}};
  });
  const result=await new AliyunOssStorageAdapter(testOssConfig).put(key,Readable.from([bytes]),mime,100);
  expect(result).toMatchObject({bytes:bytes.length,contentType:mime,version:'"fixture-etag"'});
  expect(request).toHaveBeenCalledOnce();
});
it('deletes the exact signed OSS version instead of leaving it behind a delete marker', async () => {
  const request=vi.spyOn(OSS.prototype,'request').mockResolvedValue({status:204,res:{status:204}});
  const storage=new AliyunOssStorageAdapter(testOssConfig);
  await storage.remove('resource-id','oss-version:real-object-version');
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({method:'DELETE',object:'uploads/resource-id',subres:{versionId:'real-object-version'}}));
  await storage.remove('resource-id','etag:"fixture-etag"');
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({method:'DELETE',object:'uploads/resource-id',subres:{}}));
  await expect(storage.remove('resource-id','oss-version:')).rejects.toThrow('STORAGE_VERSION_INVALID');
  expect(request).toHaveBeenCalledTimes(2);
});
it.each([
  { ...valid, 'content-length': '' }, { ...valid, 'content-length': '-1' }, { ...valid, 'content-length': '13.1' },
  { ...valid, 'content-length': '9007199254740992' }, { ...valid, 'content-type': 'invalid' },
  { ...valid, 'content-type': 'text/plain\r\nx-test: value' }, { ...valid, etag: '' },
  { ...valid, 'x-oss-version-id': '' },
  { 'content-length': '13', etag: '"fixture-etag"' },
  { 'content-type': 'text/plain', etag: '"fixture-etag"' },
])('rejects incomplete or malformed metadata: %s', async headers => {
  response(headers);
  await expect(new AliyunOssStorageAdapter(testOssConfig).head('resource-id')).rejects.toThrow('STORAGE_METADATA_INVALID');
});
it('does not accept a HEAD response without fresh object metadata', async () => {
  response(valid, 304);
  await expect(new AliyunOssStorageAdapter(testOssConfig).head('resource-id')).rejects.toThrow('STORAGE_METADATA_INVALID');
});
it('exposes fixture HEAD overrides without confusing metadata with byte validation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'oss-head-test-'));
  try {
    const storage = new MockOssStorageAdapter(directory);
    await storage.put('resource-id', Readable.from(['fixture']), 'text/plain', 100);
    storage.setHeadMetadata('resource-id', { bytes: 99, contentType: 'image/png' });
    expect(await storage.head('resource-id')).toMatchObject({ bytes: 99, contentType: 'image/png', etag: '"fixture-resource-id"' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('reads image/info and signs a crop on the same OSS version', async () => {
  const storage=new AliyunOssStorageAdapter(testOssConfig);
  const request=vi.spyOn(OSS.prototype,'request').mockResolvedValue({
    status:200, data:Buffer.from('{"ImageWidth":{"value":"1080"},"ImageHeight":{"value":"12064"}}'),
  });
  const version='oss-version:original';
  expect(await storage.imageDimensions('photo',version)).toEqual({width:1080,height:12064});
  expect(request.mock.calls[0]![0]).toMatchObject({subres:{versionId:'original','x-oss-process':'image/info'}});
  const crop={x:0,y:3932,width:1080,height:4200};
  const params=new URL(await storage.signUrl('photo',900,{version,jpegCrop:crop})).searchParams;
  expect(params.get('versionId')).toBe('original');
  expect(params.get('x-oss-process')).toBe('image/crop,x_0,y_3932,w_1080,h_4200/format,jpg/quality,Q_95');
  expect(()=>storage.signUrl('photo',900,{jpegCrop:{...crop,y:-1}})).toThrow('STORAGE_CROP_INVALID');
});

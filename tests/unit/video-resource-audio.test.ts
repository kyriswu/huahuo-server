import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareVideoResourceAudio, videoAudioIdentity } from '../../src/modules/tasks/video-resource-audio.js';
import { MockOssStorageAdapter } from '../support/oss-upload.js';

const video = Buffer.from('fixture video with AAC');
const wav = Buffer.alloc(84);
let directory: string;
let storage: MockOssStorageAdapter;
let input: { sourceKey: string; sourceVersion: string; sourceBytes: number; outputKey: string };
const signal = () => new AbortController().signal;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'resource-video-test-'));
  storage = new MockOssStorageAdapter(directory);
  const sourceKey = randomUUID();
  await storage.put(sourceKey, Readable.from([video]), 'video/mp4', video.length);
  input = { sourceKey, sourceVersion: (await storage.head(sourceKey)).version, sourceBytes: video.length, outputKey: randomUUID() };
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it('stages the pinned source privately and reuses the matched publication after a lost PUT reply', async () => {
  const read = vi.spyOn(storage, 'read');
  const upload = storage.putFile.bind(storage);
  const put = vi.spyOn(storage, 'putFile').mockImplementation(async (...args) => {
    await upload(...args);
    throw new Error('LOST_REPLY');
  });
  const convert = vi.fn(async (source: string, output: string) => {
    expect(await readFile(source)).toEqual(video);
    expect((await stat(source)).mode & 0o777).toBe(0o600);
    await writeFile(output, wav);
  });
  const first = await prepareVideoResourceAudio(storage, input, signal(), { convert });
  expect(read).toHaveBeenCalledWith(input.sourceKey, undefined, input.sourceVersion);
  expect(first).toEqual({ objectKey: input.outputKey, version: expect.stringMatching(/^oss-version:/u), sizeBytes: wav.length, mimeType: 'audio/wav' });
  expect((await storage.head(input.outputKey)).uploadSessionId).toBe(videoAudioIdentity(input));
  await expect(stat(dirname(convert.mock.calls[0]![0]))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await prepareVideoResourceAudio(storage, input, signal(), { convert })).toEqual(first);
  await expect(prepareVideoResourceAudio(storage, { ...input, sourceVersion: 'other-version' }, signal(), { convert }))
    .rejects.toThrow('AUDIO_OBJECT_IDENTITY_MISMATCH');
  expect(read).toHaveBeenCalledOnce();
  expect(convert).toHaveBeenCalledOnce();
  expect(put).toHaveBeenCalledOnce();
});

it.each([video.length - 1, video.length + 1])('checks the streamed length against the Resource size %s', async sourceBytes => {
  const convert = vi.fn();
  await expect(prepareVideoResourceAudio(storage, { ...input, sourceBytes }, signal(), { convert }))
    .rejects.toThrow('VIDEO_RESOURCE_SIZE_MISMATCH');
  expect(convert).not.toHaveBeenCalled();
  await expect(storage.head(input.outputKey)).rejects.toMatchObject({ code: 'NoSuchKey' });
});

it('rejects oversized sources and invalid output keys before reading storage', async () => {
  const head = vi.spyOn(storage, 'head');
  for (const change of [{ sourceBytes: 2 * 1024 ** 3 + 1 }, { outputKey: input.sourceKey }, { outputKey: '../replace' }]) {
    await expect(prepareVideoResourceAudio(storage, { ...input, ...change }, signal())).rejects.toThrow('VIDEO_RESOURCE_INPUT_INVALID');
  }
  expect(head).not.toHaveBeenCalled();
});

it('rejects a source whose legacy key does not identify a byte version', async () => {
  const head = vi.spyOn(storage, 'head');
  const read = vi.spyOn(storage, 'read');
  await expect(prepareVideoResourceAudio(storage, { ...input, sourceVersion: input.sourceKey }, signal()))
    .rejects.toThrow('VIDEO_RESOURCE_VERSION_UNAVAILABLE');
  expect(head).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('rechecks publication inside the caller’s lock after conversion', async () => {
  const put = vi.spyOn(storage, 'putFile');
  const convert = async (_source: string, output: string) => writeFile(output, wav);
  const result = await prepareVideoResourceAudio(storage, input, signal(), { convert, publish: async operation => {
    const otherAttempt = await prepareVideoResourceAudio(storage, input, signal(), { convert });
    const current = await operation();
    expect(current).toEqual(otherAttempt);
    return current;
  } });
  expect(result.version).toBe((await storage.head(input.outputKey)).version);
  expect(put).toHaveBeenCalledOnce();
});

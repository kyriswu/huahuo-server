import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { StoragePort } from '../storage/port.js';
import { prepareImmutableAudioObject, type AudioObject, type AudioPublication } from './audio-object.js';
import { extractLocalAudio } from './local-audio-extraction.js';

interface VideoResourceInput {
  sourceKey: string;
  sourceVersion: string;
  sourceBytes: number;
  outputKey: string;
}

export function videoAudioIdentity({ outputKey, sourceKey, sourceVersion, sourceBytes }: VideoResourceInput): string {
  return createHash('sha256').update(JSON.stringify([outputKey, sourceKey, sourceVersion, sourceBytes])).digest('hex');
}

/** The caller has resolved the owned source Resource and reserved the generated Resource UUID. */
export async function prepareVideoResourceAudio(storage: StoragePort, input: VideoResourceInput, signal: AbortSignal,
  { publish, convert = extractLocalAudio }: { publish?: AudioPublication; convert?: typeof extractLocalAudio } = {}): Promise<AudioObject> {
  const { sourceKey, sourceVersion, sourceBytes, outputKey } = input;
  if (!sourceKey || !sourceVersion || sourceKey === outputKey || !Number.isSafeInteger(sourceBytes)
    || sourceBytes < 1 || sourceBytes > 2 * 1024 ** 3 || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u.test(outputKey)) {
    throw new Error('VIDEO_RESOURCE_INPUT_INVALID');
  }
  if (sourceVersion === sourceKey) throw new Error('VIDEO_RESOURCE_VERSION_UNAVAILABLE');
  const identity = videoAudioIdentity(input);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60 * 60_000)]);
  return prepareImmutableAudioObject(storage, outputKey, identity, deadline, async (wav, directory) => {
    const path = join(directory, 'source.video');
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        done(bytes > sourceBytes ? new Error('VIDEO_RESOURCE_SIZE_MISMATCH') : null, chunk);
      },
    });
    const stream = await storage.read(sourceKey, undefined, sourceVersion);
    await pipeline(stream, limit, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: deadline });
    if (bytes !== sourceBytes) throw new Error('VIDEO_RESOURCE_SIZE_MISMATCH');
    await convert(path, wav, deadline);
  }, publish);
}

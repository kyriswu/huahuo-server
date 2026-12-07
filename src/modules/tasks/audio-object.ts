import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { LinkError, mediaUrl, type LinkMediaSource } from '../../lib/link-extraction/index.js';
import type { ObjectMetadata, StoragePort } from '../storage/port.js';
import { findUploadedObject } from '../storage/upload-session.js';
import { extractAudio, extractLinkAudio } from './audio-input.js';

export interface AudioPreparationInput { requestId: string; videoUrl: string }
export interface AudioObject { objectKey: string; version: string; mimeType: 'audio/wav'; sizeBytes: number }
export interface AudioFileResult extends AudioObject { url: string; expiresAt: string }
export type AudioPublication = (operation: () => Promise<AudioObject>) => Promise<AudioObject>;

/** The upstream caller signs a fresh URL; cached queue results contain no expiring credentials. */
export async function audioObjectLink(object: AudioObject, storage: StoragePort): Promise<AudioFileResult> {
  if (!storage.signUrl) throw new Error('AUDIO_STORAGE_NOT_CONFIGURED');
  const expiresAt = new Date(Date.now() + 900_000).toISOString();
  return { ...object, url: await storage.signUrl(object.objectKey, 900, { version: object.version, contentEncoding: 'identity' }), expiresAt };
}

export function checkAudioPreparationInput(input: AudioPreparationInput): void {
  if (!input || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u.test(input.requestId)
    || typeof input.videoUrl !== 'string' || input.videoUrl.length > 4096) throw new Error('AUDIO_PREPARATION_INPUT_INVALID');
  let url: URL;
  try { url = new URL(input.videoUrl); } catch { throw new Error('VIDEO_DOWNLOAD_URL_INVALID'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw new Error('VIDEO_DOWNLOAD_URL_INVALID');
}

/** No database, asset, transcript or local persistent state. The caller owns the returned OSS object. */
export async function prepareAudioObject(input: AudioPreparationInput, storage: StoragePort, signal: AbortSignal,
  convert = extractAudio): Promise<AudioObject> {
  checkAudioPreparationInput(input);
  const objectKey = `audio-extractions/${input.requestId}.wav`;
  const identity = createHash('sha256').update(JSON.stringify([input.requestId,input.videoUrl])).digest('hex');
  return prepareImmutableAudioObject(storage, objectKey, identity, signal, wav => convert(input.videoUrl, wav, signal));
}

/** The import owns the reserved Resource key. Signed CDN URLs can change between attempts. */
export async function prepareLinkMediaObject(input: { storageKey: string; mediaIdentity: string; url: string; sources?: LinkMediaSource[] },
  storage: StoragePort, signal: AbortSignal, publish?: AudioPublication, convert = extractAudio): Promise<AudioObject> {
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u.test(input.storageKey) || !/^[a-f\d]{64}$/u.test(input.mediaIdentity)) {
    throw new Error('LINK_MEDIA_INPUT_INVALID');
  }
  const url = mediaUrl(input.url);
  if (!url) throw new LinkError('LINK_MEDIA_URL_UNAVAILABLE');
  const timeout = AbortSignal.timeout(60 * 60_000);
  const deadline = AbortSignal.any([signal, timeout]);
  try {
    const sources = input.sources?.length ? input.sources : [{ urls: [url] }];
    return await prepareImmutableAudioObject(storage, input.storageKey, input.mediaIdentity, deadline,
      wav => extractLinkAudio(sources, wav, deadline, convert), publish);
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) throw new LinkError('LINK_MEDIA_PREPARATION_TIMEOUT');
    throw error;
  }
}

export function audioObjectFromMetadata(objectKey: string, identity: string, object: ObjectMetadata): AudioObject {
  if (object.uploadSessionId !== identity || object.contentType !== 'audio/wav'
    || !Number.isSafeInteger(object.bytes) || object.bytes < 44 || object.bytes > 1024 ** 3 || !object.version) {
    throw new Error('AUDIO_OBJECT_IDENTITY_MISMATCH');
  }
  return { objectKey, version: object.version, mimeType: 'audio/wav', sizeBytes: object.bytes };
}

/** A task may lose the PUT acknowledgement or its lease after publishing the WAV. */
export async function prepareImmutableAudioObject(storage: StoragePort, objectKey: string, identity: string, signal: AbortSignal,
  generate: (wav: string, directory: string) => Promise<void>, publish?: AudioPublication): Promise<AudioObject> {
  const putFile = storage.putFile?.bind(storage);
  if (!putFile) throw new Error('AUDIO_STORAGE_NOT_CONFIGURED');
  const result = (object: ObjectMetadata) => audioObjectFromMetadata(objectKey, identity, object);
  signal.throwIfAborted();
  const existing = await findUploadedObject(storage, objectKey);
  if (existing) return result(existing);
  const directory = await mkdtemp(join(tmpdir(), 'audio-object-'));
  try {
    const wav = join(directory, 'audio.wav');
    await generate(wav, directory);
    signal.throwIfAborted();
    const { size } = await stat(wav);
    if (size < 44 || size > 1024 ** 3) throw new Error('AUDIO_OUTPUT_SIZE_INVALID');
    const upload = async () => {
      signal.throwIfAborted();
      try { await putFile(objectKey, wav, 'audio/wav', identity); }
      catch (error) {
        // A lost PUT response can still have published the immutable object.
        const published = await findUploadedObject(storage, objectKey);
        if (!published) throw error;
        return result(published);
      }
      const published = await findUploadedObject(storage, objectKey);
      if (!published) throw new Error('AUDIO_OBJECT_NOT_READY');
      return result(published);
    };
    if (!publish) return await upload();
    return await publish(async () => {
      const existing = await findUploadedObject(storage, objectKey);
      return existing ? result(existing) : upload();
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

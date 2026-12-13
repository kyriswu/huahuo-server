import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

import { DomainError } from '../../lib/domain-error.js';

const run = promisify(execFile);
const sampleRate = 16_000;
const bytesPerMs = 32;
const maxClipMs = 12_000;
const minClipMs = 3_500;
const maxSourceBytes = 1024 ** 3;
let stagedBytes = 0;
const maxWindows = 4;

export interface TimeWindow { startMs: number; endMs: number }
export interface TimedSpeaker extends TimeWindow { speakerId: string | null }
export interface SpeakerClip { speakerId: string; windows: TimeWindow[] }

export function speakerClips(segments: readonly TimedSpeaker[], durationSeconds: number): SpeakerClip[] {
  const end = Math.round(durationSeconds * 1000);
  if (!Number.isSafeInteger(end) || end <= 0) return [];
  const boundaries = segments.filter(part => Number.isSafeInteger(part.startMs) && Number.isSafeInteger(part.endMs)
    && part.startMs >= 0 && part.startMs < end && part.endMs > part.startMs).flatMap(part => [
    { time: part.startMs, speakerId: part.speakerId, delta: 1 },
    { time: Math.min(end, part.endMs), speakerId: part.speakerId, delta: -1 },
  ]).sort((a, b) => a.time - b.time);
  const active = new Map<string | null, number>();
  const grouped = new Map<string, TimeWindow[]>();
  let startMs = 0;
  for (const { time, speakerId, delta } of boundaries) {
    const solo = active.size === 1 ? active.keys().next().value : undefined;
    if (solo && time > startMs) {
      const windows = grouped.get(solo) ?? [];
      const prior = windows.at(-1);
      if (prior?.endMs === startMs) prior.endMs = time;
      else windows.push({ startMs, endMs: time });
      grouped.set(solo, windows);
    }
    const count = (active.get(speakerId) ?? 0) + delta;
    if (count) active.set(speakerId, count);
    else active.delete(speakerId);
    startMs = time;
  }
  return [...grouped].flatMap(([speakerId, allWindows]) => {
    const portions = allWindows.filter(window => window.endMs - window.startMs >= 500);
    let left = maxClipMs;
    const windows: TimeWindow[] = [];
    portions.sort((a, b) => (b.endMs - b.startMs) - (a.endMs - a.startMs));
    for (const { startMs, endMs } of portions.slice(0, maxWindows)) {
      if (left < 500) break;
      const duration = Math.min(left, endMs - startMs);
      left -= duration;
      windows.push({ startMs, endMs: startMs + duration });
    }
    return maxClipMs - left >= minClipMs ? [{ speakerId, windows: windows.sort((a, b) => a.startMs - b.startMs) }] : [];
  });
}

/** Stage the versioned audio once so the decoder can seek in containers such as M4A. */
export async function stageVoiceprintAudio(open: () => Promise<Readable>, size: number, signal: AbortSignal) {
  if (!Number.isSafeInteger(size) || size < 1 || size > maxSourceBytes) throw new DomainError(413, 'VOICEPRINT_AUDIO_SIZE_INVALID');
  if (stagedBytes + size > maxSourceBytes) throw new Error('VOICEPRINT_TEMP_STORAGE_BUSY');
  stagedBytes += size;
  let directory: string | undefined;
  const close = async () => {
    try { if (directory) await rm(directory, { recursive: true, force: true }); }
    finally { stagedBytes -= size; }
  };
  try {
    directory = await mkdtemp(join(tmpdir(), 'huahuo-speaker-'));
    const file = join(directory, 'source');
    signal.throwIfAborted();
    const input = await open();
    let received = 0;
    await pipeline(input, async function* (source: AsyncIterable<unknown>) {
      for await (const chunk of source) {
        if (!(chunk instanceof Uint8Array) || (received += chunk.byteLength) > size) throw new Error('VOICEPRINT_AUDIO_SIZE_INVALID');
        yield chunk;
      }
    }, createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
    if (received !== size) throw new DomainError(503, 'VOICEPRINT_AUDIO_UNAVAILABLE');
    return { file, close };
  } catch (error) {
    await close();
    if (error instanceof DomainError || signal.aborted) throw error;
    throw new DomainError(503, 'VOICEPRINT_AUDIO_UNAVAILABLE');
  }
}

export async function decodeVoiceprintClip(file: string, windows: readonly TimeWindow[], signal: AbortSignal): Promise<Blob> {
  const frames: Buffer[] = [];
  const header = Buffer.alloc(44);
  for (const { startMs, endMs } of windows) {
    signal.throwIfAborted();
    const length = endMs - startMs;
    const { stdout } = await run('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', '-max_alloc', '33554432',
      '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'wav,mov,aac,mp3,ogg,flac,matroska,webm',
      '-threads', '1', '-filter_threads', '1', '-ss', String(startMs / 1000), '-i', file,
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-t', String(length / 1000), '-ac', '1', '-ar', String(sampleRate),
      '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
    ], { encoding: 'buffer', signal, timeout: 8_000, killSignal: 'SIGKILL', maxBuffer: length * bytesPerMs + 4096 }).catch((error: unknown) => {
      // ffmpeg exited with a decoding error. Signals, timeouts and host failures remain retryable.
      if (error instanceof Error && 'code' in error && error.code === 1) throw new DomainError(422, 'VOICEPRINT_AUDIO_REJECTED');
      throw new DomainError(503, 'VOICEPRINT_DECODER_UNAVAILABLE');
    });
    if (stdout.length % 2 || stdout.length > length * bytesPerMs) throw new Error('VOICEPRINT_PCM_INVALID');
    frames.push(stdout);
  }
  const pcmBytes = frames.reduce((sum, frame) => sum + frame.length, 0);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBytes, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBytes, 40);
  return new Blob([new Uint8Array(Buffer.concat([header, ...frames], 44 + pcmBytes))], { type: 'audio/wav' });
}

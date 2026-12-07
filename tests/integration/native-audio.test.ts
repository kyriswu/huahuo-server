import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const fixture = process.env.TEST_VIDEO_NATIVE_FIXTURE;

it.skipIf(!fixture)('decodes the complete HE-AACv2 presentation window without doubling the skip', async () => {
  // Synthetic stereo 440/660 Hz tones, encoded as HE-AACv2. The MP4 edit
  // selects 39690 samples at 44100 Hz after a 7106-sample preroll.
  const input = fileURLToPath(new URL('../fixtures/audio/he-aacv2-edit.m4a', import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), 'native-he-aac-'));
  const output = join(directory, 'audio.wav');
  try {
    await promisify(execFile)(join(fixture!, 'convert'), [input, output], { timeout: 20_000 });
    const wav = await readFile(output);
    expect(wav.toString('ascii', 8, 16)).toBe('WAVEfmt ');
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt16LE(34)).toBe(16);
    const data = wav.indexOf('data', 36, 'ascii');
    expect(data).toBeGreaterThanOrEqual(36);
    expect(wav.readUInt32LE(data + 4)).toBe(14_400 * 2);
    expect(wav.length - data - 8).toBe(14_400 * 2);
    expect(wav.subarray(data + 8).some(byte => byte !== 0)).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 25_000);

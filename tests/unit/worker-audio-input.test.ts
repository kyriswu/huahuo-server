import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractAudio } from '../../src/modules/tasks/audio-input.js';
import { downloadVideo } from '../../src/modules/tasks/video-download.js';
import { extractLocalAudio } from '../../src/modules/tasks/local-audio-extraction.js';

vi.mock('../../src/modules/tasks/video-download.js', () => ({ downloadVideo: vi.fn() }));
vi.mock('../../src/modules/tasks/local-audio-extraction.js', () => ({ extractLocalAudio: vi.fn() }));

describe('Worker audio input', () => {
  let directory: string;
  const signal = new AbortController().signal;
  beforeEach(async () => {
    vi.resetAllMocks();
    directory = await mkdtemp(join(tmpdir(), 'worker-audio-input-'));
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('downloads a URL, waits for extraction and removes its temporary video', async () => {
    const output = join(directory, 'result.wav');
    vi.mocked(downloadVideo).mockImplementation(async (_url, path) => { await writeFile(path, 'video'); });
    await extractAudio('https://cdn.example.com/video.mp4?signature=secret', output, signal);
    expect(downloadVideo).toHaveBeenCalledWith('https://cdn.example.com/video.mp4?signature=secret', expect.any(String), signal, undefined);
    const temporary = vi.mocked(downloadVideo).mock.calls[0]![1];
    expect(extractLocalAudio).toHaveBeenCalledWith(temporary, output, signal);
    expect(await readdir(directory)).toEqual([]);
  });

  it('preserves a local file input and removes downloads on extraction failure', async () => {
    const output = join(directory, 'result.wav');
    await extractAudio('/some/video.mp4', output, signal);
    expect(extractLocalAudio).toHaveBeenCalledWith('/some/video.mp4', output, signal);
    expect(downloadVideo).not.toHaveBeenCalled();
    vi.mocked(downloadVideo).mockImplementation(async (_url, path) => { await writeFile(path, 'partial'); });
    vi.mocked(extractLocalAudio).mockRejectedValueOnce(new Error('failure'));
    await expect(extractAudio('https://cdn.example.com/video.mp4', output, signal)).rejects.toThrow('failure');
    expect(await readdir(directory)).toEqual([]);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { runWorkerAudio } from '../../src/entrypoints/worker-audio.js';
import { extractAudio } from '../../src/modules/tasks/audio-input.js';

vi.mock('../../src/modules/tasks/audio-input.js', () => ({ extractAudio: vi.fn() }));

describe('Worker audio command', () => {
  it('waits for each conversion and limits a batch to two', async () => {
    let active = 0;
    let peak = 0;
    vi.mocked(extractAudio).mockImplementation(async () => {
      active++;
      peak = Math.max(active, peak);
      await new Promise(resolve => setImmediate(resolve));
      active--;
    });
    const code = await runWorkerAudio(['https://example.com/a.mp4', '/a.wav',
      '/local.mp4', '/b.wav', 'https://example.com/c.mp4', '/c.wav'], new AbortController().signal);
    expect(code).toBe(0);
    expect(peak).toBe(2);
    expect(active).toBe(0);
    expect(extractAudio).toHaveBeenCalledTimes(3);
  });
});

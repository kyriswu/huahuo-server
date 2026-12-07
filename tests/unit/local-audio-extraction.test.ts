import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractLocalAudio } from '../../src/modules/tasks/local-audio-extraction.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

describe('local audio extraction', () => {
  let directory: string;
  let input: string;
  let output: string;

  beforeEach(async () => {
    vi.resetAllMocks();
    directory = await mkdtemp(join(tmpdir(), 'audio-extraction-test-'));
    input = join(directory, 'video.mp4');
    output = join(directory, 'audio.wav');
    await writeFile(input, 'source');
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function childResult(code: number) {
    vi.mocked(spawn).mockImplementation((_file, args) => {
      const child = new EventEmitter();
      const temporary = (args as string[])[1]!;
      void writeFile(temporary, 'extracted').then(() => child.emit('close', code, null));
      return child as ReturnType<typeof spawn>;
    });
  }

  it('publishes the audio only after successful child exit and uses a clean environment', async () => {
    childResult(0);
    await extractLocalAudio(input, output);
    expect(await readFile(output, 'utf8')).toBe('extracted');
    expect((await readdir(directory)).sort()).toEqual(['audio.wav', 'video.mp4']);
    expect(spawn).toHaveBeenCalledWith('/usr/local/bin/audio-extract', [input, expect.any(String)],
      expect.objectContaining({ env: { LANG: 'C' }, stdio: 'ignore' }));
  });

  it('cleans partial audio after an unsuccessful child and never replaces a published file', async () => {
    childResult(3);
    await expect(extractLocalAudio(input, output)).rejects.toThrow('AUDIO_EXTRACTION_FAILED');
    expect(await readdir(directory)).toEqual(['video.mp4']);
    await writeFile(output, 'previous');
    childResult(0);
    await expect(extractLocalAudio(input, output)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(output, 'utf8')).toBe('previous');
    expect((await readdir(directory)).sort()).toEqual(['audio.wav', 'video.mp4']);
  });

  it.each([1, 2])('reports a native process or invocation failure (%i) separately from unsupported media', async code => {
    childResult(code);
    await expect(extractLocalAudio(input, output)).rejects.toThrow('AUDIO_EXTRACTOR_UNAVAILABLE');
    expect(await readdir(directory)).toEqual(['video.mp4']);
  });

  it('waits for a cancelled child to close before cleaning the output', async () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    vi.mocked(spawn).mockImplementation(() => {
      started();
      return child as unknown as ReturnType<typeof spawn>;
    });
    const extraction = extractLocalAudio(input, output, controller.signal);
    await ready;
    controller.abort();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(await readdir(directory)).toContainEqual(expect.stringMatching(/^\.audio-/u));
    const rejected = expect(extraction).rejects.toMatchObject({ name: 'AbortError' });
    child.emit('close', null, 'SIGKILL');
    await rejected;
    expect(await readdir(directory)).toEqual(['video.mp4']);
  });
});

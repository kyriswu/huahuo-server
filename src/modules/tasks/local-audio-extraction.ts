import { spawn } from 'node:child_process';
import { link, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

function runExtractor(input: string, output: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((done, reject) => {
    const child = spawn('/usr/local/bin/audio-extract', [input, output], {
      env: { LANG: 'C' },
      stdio: 'ignore',
    });
    let launchError: Error | undefined;
    const abort = () => { child.kill('SIGKILL'); };
    child.once('error', error => { launchError = error; });
    child.once('close', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (launchError) reject(Object.assign(new Error('AUDIO_EXTRACTOR_UNAVAILABLE', { cause: launchError }),
        { code: 'AUDIO_EXTRACTOR_UNAVAILABLE' }));
      else if (code !== 0) reject(Object.assign(new Error('AUDIO_EXTRACTION_FAILED'), { code: 'AUDIO_EXTRACTION_FAILED' }));
      else done();
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/** Await one local conversion inside the caller's existing Worker slot. */
export async function extractLocalAudio(input: string, output: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const destination = resolve(output);
  const directory = await mkdtemp(join(dirname(destination), '.audio-'));
  const temporary = join(directory, 'audio.wav');
  try {
    await writeFile(temporary, '', { flag: 'wx', mode: 0o600 });
    await runExtractor(resolve(input), temporary, signal);
    signal?.throwIfAborted();
    await link(temporary, destination);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

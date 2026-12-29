import { drainWork, WorkGate } from '../../lib/work-gate.js';
import { imageTiles, mergeTileText } from './tiles.js';
import { DomainError, type Scope } from '../identity/store.js';
import { currentRuntimeConfig, RuntimeSettings } from '../runtime-settings/service.js';
import type { StorageService } from '../storage/service.js';
import { ImageInterpretationAgent } from './agent.js';
import { imageInterpretationPromptKey } from './prompt.js';
import { modelImageInputError } from './input.js';

export const imageConcurrency = 3;

/** Compose the library with a business module's existing storage service. */
export function createImageInterpretations(storage: StorageService, forTask = false): ImageInterpretations {
  const settings = new RuntimeSettings(storage.pool, storage.config);
  return new ImageInterpretations(forTask ? { playback: storage.playbackForTask.bind(storage) } : storage, async () => {
    const prompt = currentRuntimeConfig()?.imageInterpretationPrompt;
    if (prompt !== undefined) return prompt;
    const { values } = await settings.load();
    return values[imageInterpretationPromptKey] as string;
  }, new ImageInterpretationAgent(storage.config.agentBaseUrl));
}

export class ImageInterpretations {
  constructor(private readonly storage: Pick<StorageService, 'playback'>, private readonly prompt: () => string | Promise<string>,
    private readonly agent: Pick<ImageInterpretationAgent, 'generate'>) {}

  async interpret(scope: Scope, resourceId: string, signal?: AbortSignal, calls = new WorkGate(imageConcurrency, 0)) {
    signal?.throwIfAborted();
    // Interactive reads require a session. Workers can read only the active owner's permanent resources.
    const image = await this.storage.playback(scope, resourceId.toLowerCase());
    const issue = modelImageInputError(image);
    if (issue) throw new DomainError(issue === 'TOO_LARGE' ? 413 : issue === 'PUBLIC_URL_UNAVAILABLE' ? 503 : 400,
      'IMAGE_INTERPRETATION_' + issue);
    signal?.throwIfAborted();
    const prompt = await this.prompt();
    signal?.throwIfAborted();
    const generate = (imageUrl: string, instruction: string, mimeType: string) => calls.run(async () => {
      if (imageUrl !== image.url && modelImageInputError({ ...image, url: imageUrl, mimeType }))
        throw new DomainError(503, 'IMAGE_INTERPRETATION_PUBLIC_URL_UNAVAILABLE');
      return this.agent.generate({ prompt: instruction, imageUrl, mimeType }, scope, signal);
    }, signal);
    const source = image.source;
    const dimensions = source && await source.dimensions(signal).catch(() => {
      signal?.throwIfAborted();
      throw new DomainError(502, 'IMAGE_INTERPRETATION_METADATA_FAILED');
    });
    signal?.throwIfAborted();
    const tiles = dimensions ? imageTiles(dimensions) : [];
    const texts: string[] = [];
    if (!source || !tiles.length) {
      texts.push(await generate(image.url, prompt, image.mimeType));
    } else {
      for (let offset = 0; offset < tiles.length; offset += imageConcurrency) {
        signal?.throwIfAborted();
        const batch = tiles.slice(offset, offset + imageConcurrency).map(async (tile, i) => {
          const context = '\n这是同一图片按从左到右、从上到下排列的第 ' + (offset + i + 1)
            + '/' + tiles.length + ' 片。只输出本片正文，不加分片说明、开场白或总结，不补写截断内容。';
          return generate(await source.crop(tile), prompt.length + context.length <= 10_000 ? prompt + context : prompt, 'image/jpeg');
        });
        texts.push(...await drainWork(batch));
      }
    }
    signal?.throwIfAborted();
    return { resourceId: image.resourceId, text: mergeTileText(texts) };
  }
}

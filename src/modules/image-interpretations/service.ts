import { DomainError, type Scope } from '../identity/store.js';
import { currentRuntimeConfig, RuntimeSettings } from '../runtime-settings/service.js';
import type { StorageService } from '../storage/service.js';
import { ImageInterpretationAgent } from './agent.js';
import { imageInterpretationPromptKey } from './prompt.js';
export const maxInterpretationImageBytes = 20 * 1024 * 1024;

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

  async interpret(scope: Scope, resourceId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    // Interactive reads require a session. Workers can read only the active owner's permanent resources.
    const image = await this.storage.playback(scope, resourceId.toLowerCase());
    const text = await this.interpretSignedImage(scope,image,signal);
    return { resourceId: image.resourceId, text };
  }

  async interpretSignedImage(scope: Scope, image: {url:string;mimeType:string;sizeBytes:number}, signal?: AbortSignal) {
    if (!/^image\/(?:jpeg|png|webp|gif)$/u.test(image.mimeType)) throw new DomainError(400, 'IMAGE_INTERPRETATION_FORMAT_UNSUPPORTED');
    if (!Number.isSafeInteger(image.sizeBytes) || image.sizeBytes < 1 || image.sizeBytes > maxInterpretationImageBytes)
      throw new DomainError(413, 'IMAGE_INTERPRETATION_TOO_LARGE');
    signal?.throwIfAborted();
    const prompt = await this.prompt();
    signal?.throwIfAborted();
    const text = await this.agent.generate({ prompt, imageUrl: image.url, mimeType: image.mimeType }, scope, signal);
    signal?.throwIfAborted();
    return text;
  }
}

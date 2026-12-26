import type { Scope } from '../identity/store.js';
import type { StorageService } from '../storage/service.js';
import { ragImageKey, type RagImageBudget, type RagImageRequest, type RagImageLink } from './query-service.js';

/** Resolve selected asset image references through the existing authorized playback service. */
export class RagImageLinks {
  constructor(private readonly storage: StorageService) {}

  async resolve(scope: Scope, input: RagImageRequest[], budget?: RagImageBudget): Promise<ReadonlyMap<string, RagImageLink>> {
    budget?.signal.throwIfAborted();
    const requests = [...new Map(input.map(image => [ragImageKey(image), image])).values()];
    if (!requests.length) return new Map();
    const links = new Map((await this.storage.playbacks(scope, requests.map(image => image.resourceId), undefined, undefined, budget))
      .filter(link => link.mimeType.startsWith('image/')).map(link => [link.resourceId, link]));
    const result = new Map<string, RagImageLink>();
    for (const image of requests) {
      const link = links.get(image.resourceId);
      if (link) result.set(ragImageKey(image), { url: link.url, expiresAt: link.expiresAt });
    }
    return result;
  }
}

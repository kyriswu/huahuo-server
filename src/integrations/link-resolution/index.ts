import type { AppConfig } from '../../config/config.js';
import { LinkError, LinkExtractor, type LinkProvider } from '../../lib/link-extraction/index.js';
import { JustOneApiAdapter } from '../justone-api.js';
import { TikHubAdapter } from '../tikhub.js';
import { DataXApiAdapter } from '../dataxapi.js';
import { XiaoyuzhouAdapter } from '../xiaoyuzhou.js';
import type { ProviderId, RecordCall } from './catalog.js';

type Options = Pick<AppConfig,'linkProviders'|'huahuoShareHost'|'justOneApiToken'|'tikHubApiToken'|'dataXApiKey'>;

export function configuredProviders(config: Options): ProviderId[] {
  const enabled: ProviderId[] = [];
  if (config.justOneApiToken) enabled.push('justone');
  if (config.tikHubApiToken) enabled.push('tikhub');
  if (config.dataXApiKey?.trim()) enabled.push('dataxapi');
  return enabled;
}

export function createLinkExtractor(config: Options, record?: RecordCall, fetchImpl: typeof fetch = fetch) {
  const providers: Record<ProviderId,LinkProvider> = {
    justone: new JustOneApiAdapter(config.justOneApiToken,fetchImpl,record),
    tikhub: new TikHubAdapter(config.tikHubApiToken,fetchImpl,record),
    dataxapi: new DataXApiAdapter(config.dataXApiKey,fetchImpl,record),
  };
  return new LinkExtractor({
    resolve(platform,url,signal,partIndex,run) {
      if (platform === 'xiaoyuzhou' || platform === 'huahuo') throw new LinkError('LINK_SOURCE_UNAVAILABLE');
      // Read the current task's runtime snapshot, never a health-based fallback.
      const id = run?.transcript?.provider ?? config.linkProviders?.[platform] ?? 'justone';
      return providers[id].resolve(platform,url,signal,partIndex,run);
    },
  }, {huahuoHost:config.huahuoShareHost,xiaoyuzhou:new XiaoyuzhouAdapter()});
}

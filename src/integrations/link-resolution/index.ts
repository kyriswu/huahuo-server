import { createProviderClients } from '../data-providers/request.js';
import type { AppConfig } from '../../config/config.js';
import { LinkError, LinkExtractor, type LinkProvider } from '../../lib/link-extraction/index.js';
import { JustOneApiAdapter } from '../justone-api.js';
import { TikHubAdapter } from '../tikhub.js';
import { DataXApiAdapter } from '../dataxapi.js';
import { XiaoyuzhouAdapter } from '../xiaoyuzhou.js';
import type { ProviderId, RecordCall } from '../data-providers/catalog.js';

type Options = Pick<AppConfig,'linkProviders'|'huahuoShareHost'|'justOneApiToken'|'tikHubApiToken'|'dataXApiKey'>;

export function createLinkExtractor(config: Options, record?: RecordCall, fetchImpl: typeof fetch = fetch,clients=createProviderClients(config,fetchImpl)) {
  const providers: Record<ProviderId,LinkProvider> = {
    justone: new JustOneApiAdapter(clients.justone,record),
    tikhub: new TikHubAdapter(clients.tikhub,record),
    dataxapi: new DataXApiAdapter(clients.dataxapi,record),
  };
  return new LinkExtractor({
    resolve(platform,url,signal,partIndex,run) {
      if (platform === 'xiaoyuzhou' || platform === 'huahuo') throw new LinkError('LINK_SOURCE_UNAVAILABLE');
      // Keep the selected vendor pinned for this job.
      const id = run?.transcript?.provider ?? config.linkProviders?.[platform] ?? 'justone';
      return providers[id].resolve(platform,url,signal,partIndex,run);
    },
  }, {huahuoHost:config.huahuoShareHost,xiaoyuzhou:new XiaoyuzhouAdapter()});
}

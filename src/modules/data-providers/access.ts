import { sourceIds, vendorsFor, type ProviderId, type Source } from '../../integrations/data-providers/catalog.js';

// Import support does not imply that a vendor can supply a WebView address.
// This list is shared by runtime validation, the admin form and the Worker.
interface AccessPolicy {
  mode: 'lookup' | 'local-first' | 'local' | 'original' | 'unverified';
  providers: ProviderId[];
}

export const accessPolicies: Record<Source,AccessPolicy> = {
  xiaohongshu: {mode:'lookup', providers:vendorsFor('xiaohongshu','share')},
  douyin: {mode:'local-first', providers:vendorsFor('douyin','share')},
  bilibili: {mode:'local', providers:[]},
  wechat: {mode:'original', providers:[]},
  wechat_channels: {mode:'unverified', providers:[]},
};

export const lookupSources = sourceIds.filter(source => accessPolicies[source].providers.length > 0);
export const externalLinkProviderKey = (source:Source) => 'externalLinkProvider.' + source;

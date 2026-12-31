import type { AppConfig } from '../../config/config.js';
import type { SettingDefinition, Values } from '../runtime-settings/registry.js';
import { sourceIds, sources, providerKey, candidates } from '../../integrations/data-providers/catalog.js';
import { accessPolicies, externalLinkProviderKey, lookupSources } from './access.js';
import { collectionProviderKey, defaultProviders, validProviders } from './collection.js';
import { platforms } from '../collection-config/plan.js';

export const providerSettings:SettingDefinition[]=[
 ...platforms.map((platform): SettingDefinition=>({
  key:collectionProviderKey(platform),category:'link-providers',type:'collection-providers',default:defaultProviders(platform),
  label:sources[platform]+' · 内容采集',description:'搜索、详情、备用详情、独立取流及自动切换供应商',effect:'下一次领取采集任务',
 })),
 ...sourceIds.map((source): SettingDefinition=>({
  key:providerKey(source),category:'link-providers',type:'select',default:'justone',options:candidates(source),
  label:sources[source]+' · 链接解析',description:'资产导入供应商',effect:'下一次导入任务执行',
 })),
 ...lookupSources.map((source): SettingDefinition=>({
  key:externalLinkProviderKey(source),category:'link-providers',type:'select',default:'justone',options:accessPolicies[source].providers,
  label:sources[source]+' · 链接管理',description:'原文访问供应商',effect:'下一次需要向供应商获取原文地址时',
 })),
];

export const validCollectionSetting=(key:string,value:unknown)=>
  platforms.some(platform=>key===collectionProviderKey(platform) && validProviders(platform,value));

// Link jobs enter the request-scoped runtime snapshot. Collection reads the
// same row in the statement that leases a page or work, including on retries.
export function linkSelections(v:Values) {
  return {
    linkProviders:Object.fromEntries(sourceIds.map(source=>[source,v[providerKey(source)]])) as AppConfig['linkProviders'],
    externalLinkProviders:Object.fromEntries(lookupSources.map(source=>[source,v[externalLinkProviderKey(source)]])) as AppConfig['externalLinkProviders'],
  };
}

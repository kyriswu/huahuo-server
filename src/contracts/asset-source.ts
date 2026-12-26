import { Type } from '@sinclair/typebox';
import type { AssetKind } from './asset-kind.js';

export const assetSources = {
  home: 'home_upload',
  freeCreate: 'free_create',
  chat: 'ai_chat',
  externalWorld: 'external_world',
  dailyTopic: 'daily_topic',
  recorder: 'recorder_card',
} as const;
export type AssetSource = typeof assetSources[keyof typeof assetSources];

export const sourceKinds = [
  { source: assetSources.home, label: '首页', kind: ['image', 'file', 'audio', 'link', 'creative'] },
  { source: assetSources.freeCreate, label: '自由创作', kind: ['creative'] },
  { source: assetSources.chat, label: '聊天页', kind: ['image', 'file', 'creative'] },
  { source: assetSources.externalWorld, label: '外部世界', kind: ['link'] },
  { source: assetSources.dailyTopic, label: '今日选题', kind: ['link'] },
  { source: assetSources.recorder, label: '录音卡', kind: ['audio'] },
] as const satisfies readonly { source: AssetSource; label: string; kind: readonly AssetKind[] }[];

export const sourceKindSchema = Type.String({enum: Object.values(assetSources)});
export const sourcePairCount = sourceKinds.reduce((count, option) => count + option.kind.length, 0);

type SourceOption = typeof sourceKinds[number];
export type SourceFor<K extends AssetKind> = {
  [Option in SourceOption as Option['source']]: K extends Option['kind'][number] ? Option['source'] : never
}[AssetSource];

export function sourcesForKind(kind: AssetKind) {
  return sourceKinds.filter(option => option.kind.some(value => value === kind)).map(option => option.source);
}

export function isLinkSource(value: unknown): value is SourceFor<'link'> {
  return sourcesForKind('link').some(source => source === value);
}

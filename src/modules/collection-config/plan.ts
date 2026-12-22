import type { SystemTag } from '../system-tags/plan.js';
import { validProviders, type CollectionProviders } from './providers.js';

export const platformNames = {xiaohongshu: '小红书', douyin: '抖音', bilibili: 'B 站'};
export type Platform = keyof typeof platformNames;
export const platforms = Object.keys(platformNames) as Platform[];
export const maxCount = 1000;
export const maxTimes = 24;
export const clockPattern = '^([01][0-9]|2[0-3]):[0-5][0-9]$';

export type Selection = {tagId: string; count: number | null};
export interface PlatformPlan {
  platform: Platform;
  enabled: boolean;
  defaultCount: number;
  providers: CollectionProviders;
  topics: Selection[];
}
export interface Plan {
  enabled: boolean;
  times: string[];
  platforms: PlatformPlan[];
}
export type Topic = Pick<SystemTag, 'id'> & {path: string[]; available: boolean};
export type Settings = {revision: string; plan: Plan; topics: Topic[]};

export function canonical(plan: Plan): Plan {
  return {enabled: plan.enabled, times: [...plan.times].sort(),
    platforms: plan.platforms.map(p => ({
      platform: p.platform, enabled: p.enabled, defaultCount: p.defaultCount,
      providers: {search:p.providers.search, detail:p.providers.detail, fallback:p.providers.fallback, media:p.providers.media},
      topics: p.topics.map(t => ({tagId: t.tagId, count: t.count})).sort((a,b) => a.tagId.localeCompare(b.tagId)),
    })).sort((a,b) => platforms.indexOf(a.platform) - platforms.indexOf(b.platform))};
}

export function planIssue(plan: Plan, current: Settings) {
  if (!plan.times.length || plan.times.length > maxTimes || new Set(plan.times).size !== plan.times.length ||
      plan.times.some(t => !new RegExp(clockPattern).test(t))) return 'COLLECTION_TIME_INVALID';
  if (plan.platforms.length !== platforms.length || !platforms.every(key => plan.platforms.some(p => p.platform === key))) {
    return 'COLLECTION_PLATFORM_INVALID';
  }
  const validCount = (n: number) => Number.isInteger(n) && n >= 1 && n <= maxCount;
  const topics = new Map(current.topics.map(t => [t.id, t]));
  for (const p of plan.platforms) {
    if (!validCount(p.defaultCount)) return 'COLLECTION_COUNT_INVALID';
    if (!validProviders(p.platform, p.providers)) return 'COLLECTION_PROVIDER_INVALID';
    const previous = new Map(current.plan.platforms.find(old => old.platform === p.platform)!.topics.map(t => [t.tagId,t.count]));
    const seen = new Set<string>();
    for (const {tagId, count} of p.topics) {
      if (count !== null && !validCount(count)) return 'COLLECTION_COUNT_INVALID';
      const topic = topics.get(tagId);
      if (!topic || seen.has(tagId)) return 'COLLECTION_TOPIC_INVALID';
      // A paused selection may be retained or removed, never added or edited.
      if (!topic.available && previous.get(tagId) !== count) return 'COLLECTION_TOPIC_DISABLED';
      seen.add(tagId);
    }
  }
}

export function totals(plan: Plan, topics: Topic[]) {
  const active = new Set(topics.filter(t => t.available).map(t => t.id));
  const rows = plan.platforms.map(p => {
    const included = p.topics.filter(t => active.has(t.tagId));
    return {platform: p.platform, selected: p.topics.length, paused: p.topics.length - included.length,
      perRun: included.reduce((n,t) => n + (t.count ?? p.defaultCount), 0)};
  });
  const perRun = rows.reduce((n, row, i) => n + (plan.platforms[i]!.enabled ? row.perRun : 0), 0);
  return {rows, perRun, perDay: plan.enabled ? perRun * plan.times.length : 0};
}

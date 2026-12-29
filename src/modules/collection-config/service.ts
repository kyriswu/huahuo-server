import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { assertAdminSession, assertSuperadmin, type AdminScope } from '../admin/service.js';
import { DomainError, transaction } from '../identity/store.js';
import { pathsFor } from '../system-tags/plan.js';
import { dictionary, lockDictionary } from '../system-tags/service.js';
import { defaultProviders, validProviders } from './providers.js';
import { canonical, planIssue, platforms, type Plan, type Platform, type PlatformPlan, type Selection, type Settings } from './plan.js';

interface ConfigRow {
  routes: Record<string,unknown>;
  enabled: boolean;
  daily_minutes: number[];
  platforms: Record<Platform, {enabled: boolean; default_count: number; providers?: unknown}>;
}

function clock(minutes: number) {
  return [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');
}

async function snapshot(tx: pg.PoolClient): Promise<Settings> {
  await lockDictionary(tx);
  const tags = pathsFor(await dictionary(tx));
  const children = new Map<string | null, typeof tags>();
  for (const tag of tags) {
    const list = children.get(tag.parentId) ?? [];
    list.push(tag);
    children.set(tag.parentId, list);
  }
  const topics = (children.get(null) ?? []).flatMap(root => (children.get(root.id) ?? [])
    .map(({id, path, available}) => ({id, path, available})));
  const config = (await tx.query<ConfigRow>(
    `SELECT c.enabled, c.daily_minutes, c.platforms, r."values" AS routes
       FROM collection_config c CROSS JOIN runtime_configuration r WHERE c.singleton AND r.singleton`)).rows[0];
  if (!config) throw new DomainError(503, 'COLLECTION_CONFIG_UNAVAILABLE');
  const selected = (await tx.query<Selection & {platform: Platform}>(
    'SELECT platform, tag_id AS "tagId", item_count AS count FROM collection_topics')).rows;
  const plan = canonical({enabled: config.enabled, times: config.daily_minutes.map(clock),
    platforms: platforms.map(platform => {
      const policy = config.platforms[platform];
      // Only plans saved before provider selection lack a policy. Never silently replace a malformed one.
      const key = 'collectionProvider.' + platform;
      const providers = Object.hasOwn(config.routes,key) ? config.routes[key]
        : policy.providers === undefined ? defaultProviders(platform) : policy.providers;
      if (!validProviders(platform, providers)) throw new DomainError(503, 'COLLECTION_CONFIG_UNAVAILABLE');
      return {platform, enabled: policy.enabled, defaultCount: policy.default_count, providers,
        topics: selected.filter(t => t.platform === platform)};
    })});
  const revision = createHash('sha256').update(JSON.stringify({plan, topics})).digest('hex');
  return {plan, topics, revision};
}

async function saveTopics(tx: pg.PoolClient, previous: PlatformPlan, next: PlatformPlan) {
  const {platform, topics} = next;
  const before = new Map(previous.topics.map(t => [t.tagId,t.count]));
  const after = new Set(topics.map(t => t.tagId));
  const remove = previous.topics.filter(t => !after.has(t.tagId)).map(t => t.tagId);
  const changes = topics.filter(t => before.get(t.tagId) !== t.count);
  if (remove.length) {
    await tx.query('DELETE FROM collection_topics WHERE platform=$1 AND tag_id=ANY($2::uuid[])', [platform, remove]);
  }
  if (changes.length) {
    await tx.query(`INSERT INTO collection_topics(platform, tag_id, item_count)
      SELECT $1, "tagId", count FROM jsonb_to_recordset($2::jsonb) AS t("tagId" uuid, count integer)
      ON CONFLICT (platform, tag_id) DO UPDATE SET item_count=EXCLUDED.item_count`, [platform, JSON.stringify(changes)]);
  }
}

export class CollectionConfig {
  constructor(private readonly pool: pg.Pool) {}

  read(scope: AdminScope) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      return snapshot(tx);
    });
  }

  save(scope: AdminScope, input: Plan, expected: string, trace: string) {
    return transaction(this.pool, async tx => {
      await assertSuperadmin(tx, scope);
      // Serialize the old editor with the one-time move and the new editor.
      // Re-read the storage boundary after acquiring the singleton locks.
      await lockDictionary(tx);
      await tx.query('SELECT singleton FROM collection_config WHERE singleton FOR UPDATE');
      await tx.query('SELECT singleton FROM runtime_configuration WHERE singleton FOR UPDATE');
      const moved = (await tx.query(`SELECT 1 FROM pg_constraint
        WHERE conrelid='public.collection_config'::regclass AND conname='collection_config_schedule_only'`)).rowCount;
      const current = await snapshot(tx);
      if (current.revision !== expected) throw new DomainError(409, 'COLLECTION_STALE');
      const issue = planIssue(input, current);
      if (issue) throw new DomainError(400, issue);
      const next = canonical(input);
      if (JSON.stringify(next) === JSON.stringify(current.plan)) return current;
      const minutes = next.times.map(time => Number(time.slice(0,2)) * 60 + Number(time.slice(3)));
      const policies = Object.fromEntries(next.platforms.map(p => [p.platform, {
        enabled: p.enabled, default_count: p.defaultCount, ...(!moved && {providers:p.providers}),
      }]));
      if (moved) {
        const changes = next.platforms.filter((p,index) =>
          JSON.stringify(p.providers) !== JSON.stringify(current.plan.platforms[index]!.providers));
        if (changes.length) {
          const routes = Object.fromEntries(changes.map(p => ['collectionProvider.'+p.platform,p.providers]));
          await tx.query(`UPDATE runtime_configuration SET "values"="values" || $1::jsonb,
            revision=revision+1,updated_by=$2,updated_at=now() WHERE singleton`,[JSON.stringify(routes),scope.adminId]);
        }
      }
      await tx.query(`UPDATE collection_config
        SET enabled=$1, daily_minutes=$2, platforms=$3, updated_by=$4, updated_at=now() WHERE singleton`,
      [next.enabled, minutes, JSON.stringify(policies), scope.adminId]);
      for (const [index, platform] of next.platforms.entries()) {
        await saveTopics(tx, current.plan.platforms[index]!, platform);
      }
      await tx.query(`INSERT INTO admin_audit_events(id,admin_id,action,reason,trace_id)
        VALUES ($1,$2,'collection_config.update',$3,$4)`,
      [randomUUID(), scope.adminId, JSON.stringify({before: current.plan, after: next}), trace]);
      return snapshot(tx);
    });
  }
}

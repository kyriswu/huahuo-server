import { sql } from 'drizzle-orm';
import { bigint, boolean, check, date, doublePrecision, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
export const schemaMigrations = pgTable('schema_migrations', {
  version: integer().primaryKey(), checksum: text().notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
});

const instant = (name: string) => timestamp(name, { withTimezone: true });
const articleMax = 4_503_599_627_370_495;
const actions = ['fetch', 'waiting_asr', 'save', 'index', 'repair', 'reconcile', 'revoke', 'idle', 'blocked'] as const;
const counters = ['block', 'chunk', 'build', 'change'] as const;
const events = ['article_collected', 'content_ready', 'withdrawn'] as const;

export const worldSources = pgTable('world_sources', {
  sourceKey: text('source_key').primaryKey(),
  platform: text().notNull(),
  enabled: boolean().notNull().default(false),
  scanState: jsonb('scan_state').$type<Record<string, unknown>>().notNull().default({}),
  nextRunAt: instant('next_run_at').notNull().defaultNow(),
  leaseToken: uuid('lease_token'),
  leaseUntil: instant('lease_until'),
}, t => [
  index('world_sources_due').on(t.nextRunAt, t.sourceKey).where(sql`${t.enabled}`),
  check('world_sources_source_key_check', sql`btrim(${t.sourceKey}) <> ''`),
  check('world_sources_platform_check', sql`btrim(${t.platform}) <> ''`),
  check('world_sources_scan_state_check', sql`jsonb_typeof(${t.scanState}) = 'object'`),
  check('world_sources_check', sql`(${t.leaseToken} IS NULL) = (${t.leaseUntil} IS NULL)`),
]);

export const worldProviderBackoff = pgTable('world_provider_backoff', {
  route: text().primaryKey(),
  failures: integer().notNull(),
  retryAt: instant('retry_at').notNull(),
  failedAt: instant('failed_at').notNull(),
}, t => [check('world_provider_backoff_failures_check', sql`${t.failures} > 0`)]);

export const worldIngestItems = pgTable('world_ingest_items', {
  articleId: bigint('article_id', { mode: 'number' }).generatedAlwaysAsIdentity({ maxValue: articleMax }).primaryKey(),
  platform: text().notNull(),
  platformItemId: text('platform_item_id').notNull(),
  sourceKey: text('source_key').notNull(),
  sourceKeys: text('source_keys').array().notNull().default([]),
  sourceUrl: text('source_url').notNull(),
  firstSeenAt: instant('first_seen_at').notNull().defaultNow(),
  lastSeenAt: instant('last_seen_at').notNull().defaultNow(),
  asrMaterial: jsonb('asr_material'),
  asrRequired: boolean('asr_required').notNull().default(false),
  nextAction: text('next_action', { enum: actions }).notNull().default('fetch'),
  dueAt: instant('due_at').notNull().defaultNow(),
  leaseToken: uuid('lease_token'),
  leaseUntil: instant('lease_until'),
  attempts: integer().notNull().default(0),
  lastErrorCode: text('last_error_code'),
  inputHash: text('input_hash'),
  pendingPlan: jsonb('pending_plan').$type<Record<string, unknown>>(),
  revokedAt: instant('revoked_at'),
}, t => [
  unique('world_ingest_items_platform_platform_item_id_key').on(t.platform, t.platformItemId),
  index('world_ingest_ready').on(t.dueAt, t.articleId).where(sql`${t.nextAction} NOT IN ('idle','blocked')`),
  index('world_ingest_source').on(t.sourceKey, t.lastSeenAt.desc(), t.articleId),
  index('world_ingest_feed_time').on(t.firstSeenAt.desc(), t.articleId.desc())
    .where(sql`${t.revokedAt} IS NULL AND ${t.inputHash} IS NOT NULL`),
  check('world_ingest_items_article_id_check', sql`${t.articleId} BETWEEN 1 AND ${articleMax}`),
  check('world_ingest_items_platform_check', sql`btrim(${t.platform}) <> ''`),
  check('world_ingest_items_platform_item_id_check', sql`btrim(${t.platformItemId}) <> ''`),
  check('world_ingest_items_source_key_check', sql`btrim(${t.sourceKey}) <> ''`),
  check('world_ingest_items_source_keys_check', sql`cardinality(${t.sourceKeys}) = 0 OR
    (array_ndims(${t.sourceKeys}) = 1 AND array_position(${t.sourceKeys}, NULL) IS NULL)`),
  check('world_ingest_items_source_url_check', sql`btrim(${t.sourceUrl}) <> ''`),
  check('world_ingest_items_next_action_check', sql`${t.nextAction} IN ${actions}`),
  check('world_ingest_items_check', sql`(${t.leaseToken} IS NULL) = (${t.leaseUntil} IS NULL)`),
  check('world_ingest_items_attempts_check', sql`${t.attempts} >= 0`),
  check('world_ingest_items_asr_material_check', sql`jsonb_typeof(${t.asrMaterial}) = 'object'`),
  check('world_ingest_items_pending_plan_check', sql`jsonb_typeof(${t.pendingPlan}) = 'object'`),
]);

export const worldAsrParts = pgTable('world_asr_parts', {
  articleId: bigint('article_id', { mode: 'number' }).notNull(),
  ordinal: integer().notNull(),
  partId: text('part_id').notNull(),
  objectId: uuid('object_id').notNull().unique(),
  bucket: text().notNull(),
  objectVersion: text('object_version'),
  sizeBytes: bigint('size_bytes', { mode: 'number' }),
  readyAt: instant('ready_at'),
  taskId: uuid('task_id').unique(),
  retries: integer().notNull().default(0),
}, t => [
  primaryKey({ columns: [t.articleId,t.ordinal] }),
  unique().on(t.articleId,t.partId),
  check('world_asr_parts_ordinal_check', sql`${t.ordinal} BETWEEN 0 AND 63`),
  check('world_asr_parts_part_id_check', sql`btrim(${t.partId}) <> ''`),
  check('world_asr_parts_size_bytes_check', sql`${t.sizeBytes} BETWEEN 45 AND 1073741824`),
  check('world_asr_parts_retries_check', sql`${t.retries} >= 0`),
  check('world_asr_parts_check', sql`(${t.objectVersion} IS NULL)=(${t.readyAt} IS NULL) AND (${t.sizeBytes} IS NULL)=(${t.readyAt} IS NULL)`),
  check('world_asr_parts_check1', sql`${t.taskId} IS NULL OR ${t.readyAt} IS NOT NULL`),
]);

export const worldCounters = pgTable('world_counters', {
  counterKey: text('counter_key', { enum: counters }).primaryKey(),
  lastValue: bigint('last_value', { mode: 'number' }).notNull().default(0),
}, t => [
  check('world_counters_counter_key_check', sql`${t.counterKey} IN ${counters}`),
  check('world_counters_last_value_check', sql`${t.lastValue} BETWEEN 0 AND 9007199254740991`),
]);

export const worldChanges = pgTable('world_changes', {
  cursorId: bigint('cursor_id', { mode: 'number' }).primaryKey(),
  articleId: bigint('article_id', { mode: 'number' }).notNull(),
  eventKind: text('event_kind', { enum: events }).notNull(),
  inputHash: text('input_hash'),
  committedAt: instant('committed_at').notNull().defaultNow(),
}, t => [
  unique('world_changes_article_id_event_kind_key').on(t.articleId, t.eventKind),
  check('world_changes_cursor_id_check', sql`${t.cursorId} BETWEEN 1 AND 9007199254740991`),
  check('world_changes_article_id_check', sql`${t.articleId} BETWEEN 1 AND ${articleMax}`),
  check('world_changes_event_kind_check', sql`${t.eventKind} IN ${events}`),
]);

export const newsTaggingCursor = pgTable('news_tagging_cursor', {
  singleton: boolean().primaryKey().default(true),
  cursorId: bigint('cursor_id', {mode:'number'}).notNull().default(0),
  eligibleFrom: instant('eligible_from'),
}, t => [check('news_tagging_cursor_singleton_check',sql`${t.singleton}`),
  check('news_tagging_cursor_cursor_id_check',sql`${t.cursorId} >= 0`)]);

export const newsTaggingBatches = pgTable('news_tagging_batches', {
  collectionDate: date('collection_date').primaryKey(),
  batchId: text('batch_id').notNull().unique(),
  newArticleIds: bigint('new_article_ids',{mode:'number'}).array().notNull(),
  receivedAt: instant('received_at').notNull().default(sql`statement_timestamp()`),
  expandedAt: instant('expanded_at'),
}, t => [
  index('news_tagging_batches_pending').on(t.collectionDate).where(sql`${t.expandedAt} IS NULL`),
  check('news_tagging_batches_batch_id_check',sql`btrim(${t.batchId}) <> ''`),
  check('news_tagging_batches_new_article_ids_check',sql`cardinality(${t.newArticleIds}) = 0 OR
    (array_ndims(${t.newArticleIds}) = 1 AND array_position(${t.newArticleIds}, NULL) IS NULL
      AND 0 < ALL(${t.newArticleIds}) AND ${articleMax} >= ALL(${t.newArticleIds}))`),
]);

const tagStates = ['pending','running','tagged','unmatched','insufficient','failed','withdrawn'] as const;
export const newsTaggingJobs = pgTable('news_tagging_jobs', {
  articleId: bigint('article_id',{mode:'number'}).primaryKey(),
  collectionDate: date('collection_date'),
  inputHash: text('input_hash').notNull(),
  state: text('state',{enum:tagStates}).notNull().default('pending'),
  dueAt: instant('due_at').notNull().defaultNow(),
  leaseToken: uuid('lease_token'),
  attempts: integer().notNull().default(0),
  classifier: text(),
  scores: jsonb().notNull().default([]),
  updatedAt: instant('updated_at').notNull().defaultNow(),
}, t => [
  index('news_tagging_due').on(t.dueAt,t.articleId).where(sql`${t.state} IN ('pending','running')`),
  index('news_tagging_by_day').on(t.collectionDate,t.state),
  check('news_tagging_jobs_article_id_check',sql`${t.articleId} BETWEEN 1 AND ${articleMax}`),
  check('news_tagging_jobs_input_hash_check',sql`${t.inputHash} ~ '^[0-9a-f]{64}$'`),
  check('news_tagging_jobs_state_check',sql`${t.state} IN ${tagStates}`),
  check('news_tagging_jobs_attempts_check',sql`${t.attempts} >= 0`),
  check('news_tagging_jobs_scores_check',sql`jsonb_typeof(${t.scores})='array'`),
  check('news_tagging_jobs_check',sql`(${t.state}='running') = (${t.leaseToken} IS NOT NULL)`),
]);

export const externalLinks = pgTable('external_links', {
  id: text().primaryKey(),
  platform: text().notNull(),
  platformItemId: text('platform_item_id').notNull(),
  partId: text('part_id').notNull().default(''),
  accessScope: text('access_scope').notNull(),
  accessUrl: text('access_url').notNull(),
  updatedAt: instant('updated_at').notNull().default(sql`clock_timestamp()`),
}, t => [
  unique('external_links_target').on(t.platform,t.platformItemId,t.partId,t.accessScope),
  check('external_links_platform_check',sql`${t.platform} IN ('xiaohongshu','douyin','bilibili','wechat','wechat_channels')`),
  check('external_links_platform_item_id_check',sql`length(${t.platformItemId}) BETWEEN 1 AND 256`),
]);

export const newsTagFollows = pgTable('news_tag_follows', {
  userId: uuid('user_id').notNull(),
  tagId: uuid('tag_id').notNull(),
  createdAt: instant('created_at').notNull().defaultNow(),
}, t => [
  primaryKey({columns:[t.userId,t.tagId]}),
  index('news_tag_follows_by_tag').on(t.tagId,t.userId),
]);

export const newsArticleTags = pgTable('news_article_tags', {
  articleId: bigint('article_id',{mode:'number'}).notNull(),
  tagId: uuid('tag_id').notNull(),
  score: doublePrecision().notNull(),
}, t => [
  primaryKey({columns:[t.articleId,t.tagId]}),
  index('news_tags_by_tag').on(t.tagId,t.articleId),
  check('news_article_tags_article_id_check',sql`${t.articleId} BETWEEN 1 AND ${articleMax}`),
  check('news_article_tags_score_check',sql`${t.score} BETWEEN 0 AND 1`),
]);

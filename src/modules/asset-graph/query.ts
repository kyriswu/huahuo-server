import type pg from 'pg';
import { WorkGate, WorkQueueFullError } from '../../lib/work-gate.js';
import { DomainError } from '../identity/store.js';
import { graphEligibleAssetSql } from '../content-assets/graph-source.js';
import type { DisplayPriority } from './matcher.js';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu;
type Node = {assetId: string; title: string; kind: string; createdAt: string};
type Edge = {sourceId: string; targetId: string; displayPriority: DisplayPriority};
type Neighbor = Node & {priority: DisplayPriority};
export type GraphQuery = {focusAssetId?: string; cursor?: string; sphere?: boolean};

export function graphReadCapacity(poolMax: number) {
  const active = Math.max(1, Math.floor(poolMax / 2));
  return {active, topology: Math.max(1, Math.floor(active * 2 / 3))};
}

async function admittedRead<T>(gate: WorkGate, userId: string, signal: AbortSignal, waitMs: number, read: () => Promise<T>): Promise<T> {
  const waiting = AbortSignal.any([signal, AbortSignal.timeout(waitMs)]);
  let release: () => void;
  try { release = await gate.acquire(userId, waiting); }
  catch (error) {
    signal.throwIfAborted();
    if (waiting.aborted || error instanceof WorkQueueFullError)
      throw new DomainError(503, 'ASSET_GRAPH_BUSY');
    throw error;
  }
  try {
    signal.throwIfAborted();
    return await read();
  } finally { release(); }
}

/** All graph views share at most half of the API database pool. */
export function createGraphReadGate(poolMax: number) {
  const {active} = graphReadCapacity(poolMax);
  const gate = new WorkGate(active, active * 8, 2, 4);
  return <T>(userId: string, signal: AbortSignal, read: () => Promise<T>, waitMs = 250) =>
    admittedRead(gate, userId, signal, waitMs, read);
}

/** Background panoramas use only part of the shared graph capacity. */
export function createGraphTopologyReadGate(poolMax: number, shared: ReturnType<typeof createGraphReadGate>) {
  const {topology} = graphReadCapacity(poolMax);
  const gate = new WorkGate(topology, topology * 8, 1, 1);
  const waitMs = 2500;
  return <T>(userId: string, signal: AbortSignal, read: () => Promise<T>) => {
    const deadline = performance.now() + waitMs;
    return admittedRead(gate, userId, signal, waitMs, () => {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw new DomainError(503, 'ASSET_GRAPH_BUSY');
      return shared(userId, signal, read, remaining);
    });
  };
}

const fields = "a.content_asset_id AS \"assetId\",a.title,a.asset_kind AS kind," +
  "to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS \"createdAt\"";
const eligible = graphEligibleAssetSql('a');

// Merge the bounded outgoing choices with their reverse choices first.
// All remaining incoming choices already have their final priority. Seek each
// requested group independently using the reverse priority index and an ID cursor.
function neighbors(center: string, limit: number, priorities: readonly DisplayPriority[], after?: DisplayPriority) {
  const groups = priorities.filter(priority => after === undefined || priority <= after);
  const incoming = groups.map(priority => [
    '(SELECT r.src AS id,r.display_priority AS priority FROM asset_graph_recommendations r',
    'JOIN content_assets neighbor ON neighbor.user_id=r.user_id AND neighbor.content_asset_id=r.src',
    `WHERE r.user_id=$1 AND r.dst=${center} AND r.display_priority=${priority}`,
    after === priority ? 'AND r.src>$3::uuid' : '',
    'AND ' + graphEligibleAssetSql('neighbor'),
    'AND NOT EXISTS(SELECT 1 FROM outgoing o WHERE o.id=r.src)',
    'ORDER BY r.src LIMIT ' + limit + ')',
  ].join('\n'));
  return [
    'WITH outgoing AS MATERIALIZED (SELECT r.dst AS id,r.display_priority | coalesce(back.display_priority,0) AS priority',
    'FROM asset_graph_recommendations r',
    'JOIN content_assets neighbor ON neighbor.user_id=r.user_id AND neighbor.content_asset_id=r.dst',
    'LEFT JOIN asset_graph_recommendations back ON back.user_id=r.user_id AND back.src=r.dst AND back.dst=r.src',
    `WHERE r.user_id=$1 AND r.src=${center} AND ` + graphEligibleAssetSql('neighbor') + ')',
    'SELECT id,priority FROM (SELECT id,priority FROM outgoing WHERE priority IN (' + groups.join(',') + ')',
    after === undefined ? '' : `AND (priority<${after} OR (priority=${after} AND id>$3::uuid))`,
    ...incoming.map(query => 'UNION ALL ' + query),
    ') ranked ORDER BY priority DESC,id LIMIT ' + limit,
  ].join('\n');
}

const first = '00000000-0000-0000-0000-000000000000';
const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u;

export async function readAssetGraph(tx: pg.PoolClient, userId: string, input: GraphQuery, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const focus = input.focusAssetId?.toLowerCase() ?? null;
  let after = first, time: string | null = null, afterPriority: DisplayPriority = 3;
  if (input.cursor) {
    let cursor: unknown;
    try { cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')); }
    catch { /* validated below */ }
    if (!Array.isArray(cursor) || cursor.length !== 4 || cursor[0] !== userId || cursor[1] !== focus
      || typeof cursor[2] !== 'string' || !uuid.test(cursor[2])
      || (focus ? cursor[3] !== 2 && cursor[3] !== 3 && !(input.sphere && cursor[3] === 1) : typeof cursor[3] !== 'string' || !timestamp.test(cursor[3])
        || !Number.isFinite(Date.parse(cursor[3])))) {
      throw new DomainError(400, 'ASSET_GRAPH_CURSOR_INVALID');
    }
    after = cursor[2];
    if (focus) afterPriority = cursor[3];
    else time = cursor[3];
  }
  const cursorFor = (id: string, position: string | DisplayPriority) =>
    Buffer.from(JSON.stringify([userId, focus, id, position])).toString('base64url');
  let nodes: Node[], edges: Edge[], nextCursor: string | null = null, edgesTruncated: boolean;
  let relatedAssetCount: number | undefined;
  if (focus) {
    const {rows: [window]} = await tx.query<{center: Node | null; direct: Neighbor[]; deep: Neighbor[]; total: number | null}>([
      'WITH center AS MATERIALIZED (SELECT ' + fields + ' FROM content_assets a',
      'WHERE a.user_id=$1 AND a.content_asset_id=$2 AND ' + eligible + '),',
      'direct AS (SELECT ' + fields + ',near.priority FROM center c',
      'CROSS JOIN LATERAL (' + neighbors('c."assetId"', 21, input.sphere ? [3,2,1] : [3,2], afterPriority) + ') near',
      'JOIN content_assets a ON a.user_id=$1 AND a.content_asset_id=near.id)',
      input.cursor || input.sphere ? '' : ',deep AS (SELECT ' + fields + ',near.priority FROM center c',
      input.cursor || input.sphere ? '' : 'CROSS JOIN LATERAL (' + neighbors('c."assetId"', 3, [1]) + ') near',
      input.cursor || input.sphere ? '' : 'JOIN content_assets a ON a.user_id=$1 AND a.content_asset_id=near.id)',
      'SELECT (SELECT to_jsonb(c) FROM center c) AS center,',
      // 小列表直接用本页长度。只有首屏装不下时才沿正反索引计数，和首屏使用同一个可见性快照。
      input.cursor ? 'NULL AS total,' : [
        input.sphere ? 'CASE WHEN' : 'CASE WHEN (SELECT count(*) FROM deep)>2 OR',
        input.sphere ? '(SELECT count(*) FROM direct)>20 THEN (' : '(SELECT count(*) FROM direct)+(SELECT count(*) FROM deep)>20 THEN (',
        'SELECT count(*)::int FROM (',
        'SELECT dst AS id FROM asset_graph_recommendations WHERE user_id=$1 AND src=$2',
        'UNION SELECT src AS id FROM asset_graph_recommendations WHERE user_id=$1 AND dst=$2',
        ') linked JOIN content_assets neighbor ON neighbor.user_id=$1 AND neighbor.content_asset_id=linked.id',
        'WHERE ' + graphEligibleAssetSql('neighbor') + ') END AS total,',
      ].join(' '),
      `coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.priority DESC,r."assetId") FROM direct r),'[]'::jsonb) AS direct,`,
      input.cursor || input.sphere ? "'[]'::jsonb AS deep" : `coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r."assetId") FROM deep r),'[]'::jsonb) AS deep`,
    ].join('\n'), [userId, focus, after]);
    if (!window?.center) throw new DomainError(404, 'CONTENT_ASSET_NOT_FOUND');
    const deep = window.deep.slice(0, 2);
    const direct = window.direct.slice(0, 20 - deep.length);
    if (window.direct.length > direct.length) {
      const last = direct.at(-1)!;
      nextCursor = cursorFor(last.assetId, last.priority);
    }
    const page = [...direct, ...deep];
    if (!input.cursor) relatedAssetCount = window.total ?? page.length;
    nodes = [window.center, ...page.map(({assetId,title,kind,createdAt}) => ({assetId,title,kind,createdAt}))];
    edges = page.map(({assetId, priority}) => ({sourceId: focus < assetId ? focus : assetId,
      targetId: focus < assetId ? assetId : focus, displayPriority: priority}));
    edgesTruncated = window.deep.length > deep.length;
  } else {
    // Read the recent window and its bounded neighbor sample in one round trip.
    // For a small account's first page, the CASE skips the neighbor subquery.
    const {rows: [window]} = await tx.query<{recent: Node[]; related: Node[]}>([
      'WITH recent AS MATERIALIZED (SELECT ' + fields + ' FROM content_assets a WHERE a.user_id=$1 AND ' + eligible,
      'AND ($2::timestamptz IS NULL OR (a.created_at,a.content_asset_id)<($2::timestamptz,$3::uuid))',
      'ORDER BY a.created_at DESC,a.content_asset_id DESC LIMIT 101),',
      'seed AS (SELECT "assetId" AS id,row_number() OVER (ORDER BY "createdAt" DESC,"assetId" DESC) AS ord',
      'FROM recent',
      'ORDER BY "createdAt" DESC,"assetId" DESC LIMIT 60),',
      'related AS (SELECT ' + fields + ',near.turn,s.ord FROM seed s',
      'CROSS JOIN LATERAL (SELECT n.id,row_number() OVER(ORDER BY n.priority DESC,n.id) AS turn',
      'FROM (' + neighbors('s.id', 4, [3,2]) + ') n) near',
      'JOIN content_assets a ON a.content_asset_id=near.id AND a.user_id=$1)',
      `SELECT coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r."createdAt" DESC,r."assetId" DESC) FROM recent r),'[]'::jsonb) AS recent,`,
      `CASE WHEN $2::timestamptz IS NULL AND (SELECT count(*) FROM recent)<=100 THEN '[]'::jsonb`,
      `ELSE coalesce((SELECT jsonb_agg(to_jsonb(r)-'turn'-'ord' ORDER BY r.turn,r.ord) FROM related r),'[]'::jsonb) END AS related`,
    ].join('\n'), [userId, time, after]);
    const {recent, related} = window!;
    signal?.throwIfAborted();
    if (!input.cursor && recent.length <= 100) {
      nodes = recent;
    } else {
      const seed = recent.slice(0, 60);
      const selected = new Map(seed.map(n => [n.assetId, n]));
      for (const node of related) {
        if (selected.size === 100) break;
        selected.set(node.assetId, node);
      }
      let used = seed.length;
      while (used < recent.length && selected.size < 100) {
        const node = recent[used++]!;
        selected.set(node.assetId, node);
      }
      if (used && used < recent.length) nextCursor = cursorFor(recent[used - 1]!.assetId, recent[used - 1]!.createdAt);
      nodes = [...selected.values()];
    }
    // The chosen node set is already eligible in this repeatable-read transaction.
    // Read outbound choices only between assets in the displayed window.
    const {rows} = nodes.length < 2 ? {rows: []} : await tx.query<Edge>([
      'WITH selected AS MATERIALIZED (SELECT id FROM unnest($2::uuid[]) s(id))',
      'SELECT least(r.src,r.dst) AS "sourceId",greatest(r.src,r.dst) AS "targetId",bit_or(r.display_priority)::int AS "displayPriority"',
      'FROM selected s CROSS JOIN LATERAL (SELECT src,dst,display_priority FROM asset_graph_recommendations',
      'WHERE user_id=$1 AND src=s.id AND dst=ANY($2::uuid[])) r',
      'JOIN selected d ON d.id=r.dst GROUP BY 1,2 ORDER BY 3 DESC,1,2',
    ].join('\n'), [userId, nodes.map(n => n.assetId)]);
    const covered = new Set<string>(), primary: Edge[] = [], extra: Edge[] = [];
    for (const edge of rows) {
      if (edge.displayPriority === 1) continue;
      if (!covered.has(edge.sourceId) || !covered.has(edge.targetId)) {
        primary.push(edge);
        covered.add(edge.sourceId);
        covered.add(edge.targetId);
      } else extra.push(edge);
    }
    edges = [...primary, ...extra].slice(0, 200);
    // A few evidence-backed deep connections can make isolated nodes discoverable.
    // Neither endpoint may already have a visible edge on this overview page.
    for (const edge of rows) {
      if (edges.length >= 200) break;
      if (edge.displayPriority !== 1 || covered.has(edge.sourceId) || covered.has(edge.targetId)) continue;
      edges.push(edge);
      covered.add(edge.sourceId);
      covered.add(edge.targetId);
    }
    edgesTruncated = edges.length < rows.length;
  }
  return {scope: focus ? 'focus' : 'overview',
    ...(relatedAssetCount === undefined ? {} : {relatedAssetCount}),
    nodes,
    edges, hasMore: !!nextCursor, nextCursor, nodesTruncated: !!nextCursor, edgesTruncated: edgesTruncated || Boolean(focus && nextCursor)};
}

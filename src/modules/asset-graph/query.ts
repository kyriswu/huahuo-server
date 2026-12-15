import type pg from 'pg';
import { DomainError } from '../identity/store.js';
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu;
type Node = {
  assetId: string;
  title: string;
  kind: string;
  createdAt: string;
};
type Edge = {
  sourceId: string;
  targetId: string;
};
export type GraphQuery = {
  focusAssetId?: string;
  cursor?: string;
};
const fields = `a.content_asset_id AS "assetId",a.title,a.asset_kind AS kind,
 to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"`;
const neighbors = (where: string, limit: number) => `
 (SELECT asset_hi AS id FROM asset_graph_visible_edges WHERE user_id=$1 AND asset_lo=${where}
 AND asset_hi > $3::uuid ORDER BY asset_hi LIMIT ${limit})
 UNION ALL
 (SELECT asset_lo AS id FROM asset_graph_visible_edges WHERE user_id=$1 AND asset_hi=${where}
 AND asset_lo > $3::uuid ORDER BY asset_lo LIMIT ${limit})`;
const first = '00000000-0000-0000-0000-000000000000';
export async function readAssetGraph(tx: pg.PoolClient, userId: string, input: GraphQuery) {
  const { rows: [state] } = await tx.query(`SELECT concat(coalesce((SELECT next_cursor FROM account_content_state WHERE user_id=$1),0),'.',
  coalesce((SELECT version FROM asset_graph_accounts WHERE user_id=$1),0)) AS version`, [userId]);
  const snapshotVersion = String(state.version), focus = input.focusAssetId?.toLowerCase() ?? null;
  let after = first, time: string | null = null;
  if (input.cursor) {
    let cursor;
    try {
      cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
    }
    catch { /* validated below */ }
    if (!Array.isArray(cursor) || cursor.length !== 5 || cursor[0] !== userId || cursor[1] !== focus || typeof cursor[3] !== 'string'
      || !uuid.test(cursor[3]) || (focus ? cursor[4] !== null : typeof cursor[4] !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u.test(cursor[4]) || !Number.isFinite(Date.parse(cursor[4]))))
      throw new DomainError(400, 'ASSET_GRAPH_CURSOR_INVALID');
    if (cursor[2] !== snapshotVersion)
      throw new DomainError(409, 'ASSET_GRAPH_CHANGED');
    after = cursor[3];
    time = cursor[4];
  }
  const cursorFor = (id: string, created: string | null) => Buffer.from(JSON.stringify([userId, focus, snapshotVersion, id, created])).toString('base64url');
  let nodes: Node[], edges: Edge[], nextCursor: string | null = null, edgesTruncated = false;
  if (focus) {
    const { rows: [center] } = await tx.query<Node>(`SELECT ${fields} FROM content_assets a
   WHERE a.user_id=$1 AND a.content_asset_id=$2 AND a.state='active'`, [userId, focus]);
    if (!center)
      throw new DomainError(404, 'CONTENT_ASSET_NOT_FOUND');
    const { rows } = await tx.query<Node>(`SELECT ${fields} FROM (${neighbors('$2', 21)}) n
   JOIN content_assets a ON a.user_id=$1 AND a.content_asset_id=n.id ORDER BY n.id LIMIT 21`, [userId, focus, after]);
    const page = rows.slice(0, 20);
    if (rows.length > 20)
      nextCursor = cursorFor(page[19]!.assetId, null);
    nodes = [center, ...page];
    edges = page.map(({ assetId }) => ({ sourceId: focus < assetId ? focus : assetId, targetId: focus < assetId ? assetId : focus }));
  }
  else {
    const { rows: recent } = await tx.query<Node>(`SELECT ${fields} FROM content_assets a WHERE a.user_id=$1 AND a.state='active'
   AND ($2::timestamptz IS NULL OR (a.created_at,a.content_asset_id)<($2::timestamptz,$3::uuid))
   ORDER BY a.created_at DESC,a.content_asset_id DESC LIMIT 101`, [userId, time, after]);
    const seed = recent.slice(0, 60);
    const { rows: related } = await tx.query<Node>(`SELECT ${fields} FROM unnest($2::uuid[]) WITH ORDINALITY s(id,ord)
   CROSS JOIN LATERAL (SELECT n.id,row_number() OVER (ORDER BY n.id) AS turn FROM (${neighbors('s.id', 4)}) n) near
   JOIN content_assets a ON a.content_asset_id=near.id AND a.user_id=$1 ORDER BY near.turn,s.ord`, [userId, seed.map(n => n.assetId), first]);
    const selected = new Map(seed.map(n => [n.assetId, n]));
    for (const node of related) {
      if (selected.size === 100)
        break;
      selected.set(node.assetId, node);
    }
    let used = seed.length;
    while (used < recent.length && selected.size < 100) {
      const node = recent[used++]!;
      selected.set(node.assetId, node);
    }
    if (used && used < recent.length)
      nextCursor = cursorFor(recent[used - 1]!.assetId, recent[used - 1]!.createdAt);
    nodes = [...selected.values()];
    const { rows } = await tx.query<Edge>(`SELECT DISTINCT asset_lo AS "sourceId",asset_hi AS "targetId"
   FROM unnest($2::uuid[]) s(id) CROSS JOIN LATERAL (
    (SELECT asset_lo,asset_hi FROM asset_graph_visible_edges WHERE user_id=$1 AND asset_lo=s.id AND (support_mask & 1)<>0 AND asset_hi=ANY($2::uuid[]) LIMIT 5)
    UNION ALL
    (SELECT asset_lo,asset_hi FROM asset_graph_visible_edges WHERE user_id=$1 AND asset_hi=s.id AND (support_mask & 2)<>0 AND asset_lo=ANY($2::uuid[]) LIMIT 5)
   ) links ORDER BY 1,2`, [userId, [...selected.keys()]]);
    edgesTruncated = rows.length > 200;
    const covered = new Set<string>(), primary: Edge[] = [], extra: Edge[] = [];
    for (const edge of rows) {
      if (!covered.has(edge.sourceId) || !covered.has(edge.targetId)) {
        primary.push(edge);
        covered.add(edge.sourceId);
        covered.add(edge.targetId);
      }
      else
        extra.push(edge);
    }
    edges = [...primary, ...extra].slice(0, 200);
  }
  return { scope: focus ? 'focus' : 'overview', snapshotVersion, nodes, edges, hasMore: !!nextCursor, nextCursor,
    nodesTruncated: !!nextCursor, edgesTruncated: edgesTruncated || Boolean(focus && nextCursor) };
}

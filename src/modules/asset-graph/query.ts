import type pg from 'pg';
import { DomainError } from '../identity/store.js';
import { graphEligibleAssetSql } from '../content-assets/graph-source.js';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu;
type Node = {assetId: string; title: string; kind: string; createdAt: string};
type Edge = {sourceId: string; targetId: string};
export type GraphQuery = {focusAssetId?: string; cursor?: string};

const fields = "a.content_asset_id AS \"assetId\",a.title,a.asset_kind AS kind," +
  "to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS \"createdAt\"";
const eligible = graphEligibleAssetSql('a');

// Both indexes are used in the direction that starts at the center. Filter
// current assets before limiting, then deduplicate mutual links.
function neighborDirection(center: string, limit: number, outbound: boolean) {
  const src = outbound ? 'src' : 'dst', dst = outbound ? 'dst' : 'src';
  return [
    '(SELECT r.' + dst + ' AS id FROM asset_graph_recommendations r',
    'JOIN content_assets neighbor ON neighbor.user_id=r.user_id AND neighbor.content_asset_id=r.' + dst,
    'WHERE r.user_id=$1 AND r.' + src + '=' + center + ' AND r.' + dst + '>$3::uuid',
    'AND ' + graphEligibleAssetSql('neighbor'),
    'ORDER BY r.' + dst + ' LIMIT ' + limit + ')',
  ].join('\n');
}
function neighbors(center: string, limit: number) {
  return neighborDirection(center, limit, true) + '\nUNION\n' + neighborDirection(center, limit, false);
}

const first = '00000000-0000-0000-0000-000000000000';
const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u;

export async function readAssetGraph(tx: pg.PoolClient, userId: string, input: GraphQuery) {
  const focus = input.focusAssetId?.toLowerCase() ?? null;
  let after = first, time: string | null = null;
  if (input.cursor) {
    let cursor: unknown;
    try { cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')); }
    catch { /* validated below */ }
    if (!Array.isArray(cursor) || cursor.length !== 4 || cursor[0] !== userId || cursor[1] !== focus
      || typeof cursor[2] !== 'string' || !uuid.test(cursor[2])
      || (focus ? cursor[3] !== null : typeof cursor[3] !== 'string' || !timestamp.test(cursor[3])
        || !Number.isFinite(Date.parse(cursor[3])))) {
      throw new DomainError(400, 'ASSET_GRAPH_CURSOR_INVALID');
    }
    after = cursor[2];
    time = cursor[3];
  }
  const cursorFor = (id: string, created: string | null) =>
    Buffer.from(JSON.stringify([userId, focus, id, created])).toString('base64url');
  let nodes: Node[], edges: Edge[], nextCursor: string | null = null, edgesTruncated = false;
  if (focus) {
    const {rows: [center]} = await tx.query<Node>(
      'SELECT ' + fields + ' FROM content_assets a WHERE a.user_id=$1 AND a.content_asset_id=$2 AND ' + eligible,
      [userId, focus],
    );
    if (!center) throw new DomainError(404, 'CONTENT_ASSET_NOT_FOUND');
    const {rows} = await tx.query<Node>([
      'SELECT ' + fields + ' FROM (' + neighbors('$2', 21) + ') n',
      'JOIN content_assets a ON a.user_id=$1 AND a.content_asset_id=n.id ORDER BY n.id LIMIT 21',
    ].join('\n'), [userId, focus, after]);
    const page = rows.slice(0, 20);
    if (rows.length > 20) nextCursor = cursorFor(page[19]!.assetId, null);
    nodes = [center, ...page];
    edges = page.map(({assetId}) => ({sourceId: focus < assetId ? focus : assetId, targetId: focus < assetId ? assetId : focus}));
  } else {
    const {rows: recent} = await tx.query<Node>([
      'SELECT ' + fields + ' FROM content_assets a WHERE a.user_id=$1 AND ' + eligible,
      'AND ($2::timestamptz IS NULL OR (a.created_at,a.content_asset_id)<($2::timestamptz,$3::uuid))',
      'ORDER BY a.created_at DESC,a.content_asset_id DESC LIMIT 101',
    ].join('\n'), [userId, time, after]);
    if (!input.cursor && recent.length <= 100) {
      nodes = recent;
    } else {
      const seed = recent.slice(0, 60);
      const {rows: related} = await tx.query<Node>([
        'SELECT ' + fields + ' FROM unnest($2::uuid[]) WITH ORDINALITY s(id,ord)',
        'CROSS JOIN LATERAL (SELECT n.id,row_number() OVER(ORDER BY n.id) AS turn',
        'FROM (' + neighbors('s.id', 4) + ') n ORDER BY n.id LIMIT 4) near',
        'JOIN content_assets a ON a.content_asset_id=near.id AND a.user_id=$1 ORDER BY near.turn,s.ord',
      ].join('\n'), [userId, seed.map(n => n.assetId), first]);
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
    // Only the (at most five) outbound choices of each displayed asset are read.
    const {rows} = await tx.query<Edge>([
      'WITH selected AS MATERIALIZED (SELECT id FROM unnest($2::uuid[]) s(id))',
      'SELECT DISTINCT least(r.src,r.dst) AS "sourceId",greatest(r.src,r.dst) AS "targetId"',
      'FROM selected s CROSS JOIN LATERAL (SELECT src,dst FROM asset_graph_recommendations',
      'WHERE user_id=$1 AND src=s.id LIMIT 5) r',
      'JOIN selected d ON d.id=r.dst ORDER BY 1,2',
    ].join('\n'), [userId, nodes.map(n => n.assetId)]);
    edgesTruncated = rows.length > 200;
    const covered = new Set<string>(), primary: Edge[] = [], extra: Edge[] = [];
    for (const edge of rows) {
      if (!covered.has(edge.sourceId) || !covered.has(edge.targetId)) {
        primary.push(edge);
        covered.add(edge.sourceId);
        covered.add(edge.targetId);
      } else extra.push(edge);
    }
    edges = [...primary, ...extra].slice(0, 200);
  }
  return {scope: focus ? 'focus' : 'overview',
    nodes,
    edges, hasMore: !!nextCursor, nextCursor, nodesTruncated: !!nextCursor, edgesTruncated: edgesTruncated || Boolean(focus && nextCursor)};
}

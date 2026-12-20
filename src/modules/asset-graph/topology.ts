import type pg from 'pg';
import { DomainError } from '../identity/store.js';
import { graphEligibleAssetSql } from '../content-assets/graph-source.js';

export const graphMaxNodes = 50_000;
export const graphMaxEdges = 300_000;
const eligible = graphEligibleAssetSql('a');
const metadataFields = `a.content_asset_id AS "assetId",a.title,a.asset_kind AS kind,to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"`;

type TopologyEdge = {sourceId: string; targetId: string; priority: number};

export function encodeGraphTopology(ids: string[], edges: TopologyEdge[]) {
  const indexes = new Map(ids.map((id, index) => [id, index]));
  const start = 16 + ids.length * 16;
  const buffer = Buffer.alloc(start + edges.length * 9);
  buffer.write('HAG1', 0, 'ascii');
  buffer.writeUInt32LE(ids.length, 4);
  buffer.writeUInt32LE(edges.length, 8);
  ids.forEach((id, index) => Buffer.from(id.replaceAll('-', ''), 'hex').copy(buffer, 16 + 16 * index));
  for (const [i, edge] of edges.entries()) {
    buffer.writeUInt32LE(indexes.get(edge.sourceId)!, start + 8 * i);
    buffer.writeUInt32LE(indexes.get(edge.targetId)!, start + 8 * i + 4);
    buffer[start + edges.length * 8 + i] = edge.priority;
  }
  return buffer;
}

export async function readGraphTopology(tx: pg.PoolClient, userId: string, signal: AbortSignal) {
  const {rows: nodes} = await tx.query<{id: string}>(`SELECT a.content_asset_id AS id FROM content_assets a
    WHERE a.user_id=$1 AND ${eligible} ORDER BY a.created_at,a.content_asset_id LIMIT $2`, [userId,graphMaxNodes+1]);
  signal.throwIfAborted();
  if (nodes.length > graphMaxNodes) throw new DomainError(409, 'ASSET_GRAPH_TOO_LARGE');
  const ids = nodes.map(row => row.id);
  const {rows: edges} = await tx.query<TopologyEdge>(`SELECT least(r.src,r.dst) AS "sourceId",
    greatest(r.src,r.dst) AS "targetId",bit_or(r.display_priority)::int AS priority
    FROM asset_graph_recommendations r WHERE r.user_id=$1 AND r.src=ANY($2::uuid[]) AND r.dst=ANY($2::uuid[])
    GROUP BY 1,2 ORDER BY 1,2 LIMIT $3`, [userId,ids,graphMaxEdges+1]);
  signal.throwIfAborted();
  if (edges.length > graphMaxEdges) throw new DomainError(409, 'ASSET_GRAPH_TOO_LARGE');
  return encodeGraphTopology(ids,edges);
}

export async function readGraphAssets(tx: pg.PoolClient, userId: string, input: {ids?: string; q?: string}) {
  const {ids,q} = input;
  if (Boolean(ids) === Boolean(q)) throw new DomainError(400, 'ASSET_GRAPH_QUERY_INVALID');
  if (ids) {
    const values = ids.split(',');
    if (values.length > 100 || values.some(id => !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)))
      throw new DomainError(400, 'ASSET_GRAPH_QUERY_INVALID');
    return (await tx.query(`SELECT ${metadataFields} FROM content_assets a
      WHERE a.user_id=$1 AND ${eligible} AND a.content_asset_id=ANY($2::uuid[])`, [userId,values])).rows;
  }
  const term = q!.trim();
  if (!term) return [];
  const escaped=term.replace(/[\\%_]/g,'\\$&');
  return (await tx.query(`SELECT ${metadataFields} FROM content_assets a
    WHERE a.user_id=$1 AND ${eligible} AND a.title ILIKE $2
    ORDER BY (lower(a.title)=lower($3)) DESC,a.created_at DESC,a.content_asset_id DESC LIMIT 30`, [userId,'%'+escaped+'%',term])).rows;
}

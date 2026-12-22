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

// Keep the database snapshot authoritative for degrees while limiting the pairs
// that cross the network. Isolated nodes keep their original index and degree 0.
async function readSphereTopology(tx: pg.PoolClient, userId: string, ids: string[], signal: AbortSignal) {
  const { rows } = await tx.query<{node: number; degree: number; sample: number[]}>(`
    WITH assets AS MATERIALIZED (
      SELECT id,(pos-1)::int AS idx FROM unnest($2::uuid[]) WITH ORDINALITY AS a(id,pos)
    ), pairs AS MATERIALIZED (
      SELECT least(a.idx,b.idx) AS lo,greatest(a.idx,b.idx) AS hi,bit_or(r.display_priority)::int AS priority
      FROM asset_graph_recommendations r
      JOIN assets a ON a.id=r.src JOIN assets b ON b.id=r.dst
      WHERE r.user_id=$1 GROUP BY 1,2
    ), adjacent AS (
      SELECT lo AS node,hi AS other,priority FROM pairs
      UNION ALL SELECT hi,lo,priority FROM pairs
    )
    SELECT node,count(*)::int AS degree,
      (array_agg(other*4+priority ORDER BY priority DESC,other))[1:CASE WHEN count(*)<=6 THEN 6 ELSE 3 END] AS sample
    FROM adjacent GROUP BY node`, [userId,ids]);
  signal.throwIfAborted();
  const degrees = new Uint32Array(ids.length);
  const candidates = new Map<number, number>();
  let degreeSum = 0;
  for (const {node, degree, sample} of rows) {
    degrees[node] = degree;
    degreeSum += degree;
    for (const code of sample) {
      const other = code >>> 2;
      candidates.set(Math.min(node,other)*ids.length+Math.max(node,other),code & 3);
    }
  }
  const start = 16 + ids.length * 20;
  const buffer = Buffer.alloc(start + candidates.size * 9);
  buffer.write('HAG2');
  buffer.writeUInt32LE(ids.length,4);
  buffer.writeUInt32LE(candidates.size,8);
  buffer.writeUInt32LE(degreeSum/2,12);
  ids.forEach((id,i) => {
    Buffer.from(id.replaceAll('-',''),'hex').copy(buffer,16+i*16);
    buffer.writeUInt32LE(degrees[i]!,16+ids.length*16+i*4);
  });
  let i = 0;
  for (const key of [...candidates.keys()].sort((a,b)=>a-b)) {
    buffer.writeUInt32LE(Math.floor(key/ids.length),start+i*8);
    buffer.writeUInt32LE(key%ids.length,start+i*8+4);
    buffer[start+candidates.size*8+i++] = candidates.get(key)!;
  }
  return buffer;
}

export async function readGraphTopology(tx: pg.PoolClient, userId: string, signal: AbortSignal, sphere = false) {
  const {rows: nodes} = await tx.query<{id: string}>(`SELECT a.content_asset_id AS id FROM content_assets a
    WHERE a.user_id=$1 AND ${eligible} ORDER BY a.created_at,a.content_asset_id LIMIT $2`, [userId,graphMaxNodes+1]);
  signal.throwIfAborted();
  if (nodes.length > graphMaxNodes) throw new DomainError(409, 'ASSET_GRAPH_TOO_LARGE');
  const ids = nodes.map(row => row.id);
  if (sphere) return readSphereTopology(tx,userId,ids,signal);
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

import type pg from 'pg';

export async function originalAudioResource(tx: pg.PoolClient, userId: string, assetId: string) {
 const { rows } = await tx.query<{ resource_id: string }>(`SELECT DISTINCT r.resource_id
  FROM content_asset_resource_refs ref JOIN resources r ON r.resource_id=ref.resource_id
  WHERE ref.content_asset_id=$1 AND ref.usage='original' AND r.user_id=$2
   AND r.status='ready' AND r.mime_type LIKE 'audio/%' LIMIT 2`, [assetId, userId]);
 return rows.length === 1 ? rows[0]!.resource_id : undefined;
}

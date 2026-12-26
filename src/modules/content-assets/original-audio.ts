import type pg from 'pg';

interface AudioDurationRow {
 duration_ms: unknown;
 duration_seconds: unknown;
}

// Both queries select the same playable original and scope its transcript to that resource.
function originalAudioMetadataSql(assetIdSql: string, userIdSql: string, audioAssetSql = 'true') {
 return `SELECT original.resource_id, original.duration_ms,
   coalesce(transcript.transcript->'durationSeconds', (
    SELECT j.transcript->'durationSeconds' FROM funasr_jobs j
    JOIN tasks task ON task.id=j.task_id AND task.user_id=${userIdSql}
    WHERE j.asset_id=${assetIdSql} AND j.resource_id=original.resource_id AND j.asset_applied AND j.transcript IS NOT NULL
    ORDER BY task.created_at DESC,j.task_id DESC LIMIT 1
   )) AS duration_seconds
  FROM (
   SELECT r.resource_id, r.meta->'durationMs' AS duration_ms FROM content_asset_resource_refs ref
   JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=${userIdSql} AND r.status='ready'
   WHERE ${audioAssetSql} AND ref.content_asset_id=${assetIdSql} AND ref.usage='original' AND r.mime_type ILIKE 'audio/%'
   ORDER BY (ref.anchor IS NULL OR ref.anchor='raw') DESC, ref.ref_order LIMIT 1
  ) original
  LEFT JOIN content_asset_audio_transcripts transcript ON transcript.content_asset_id=${assetIdSql} AND transcript.resource_id=original.resource_id`;
}

export const pageAudioMetadataSql = originalAudioMetadataSql('page.content_asset_id', 'page.user_id', "page.asset_kind='audio'");
const detailAudioMetadataSql = originalAudioMetadataSql('$1', '$2');

export function audioDuration(row: AudioDurationRow | undefined): string | undefined {
 if (typeof row?.duration_ms === 'number' && Number.isSafeInteger(row.duration_ms) && row.duration_ms > 0)
  return String(row.duration_ms);
 if (typeof row?.duration_seconds !== 'number') return;
 const ms = Math.round(row.duration_seconds * 1000);
 return Number.isSafeInteger(ms) && ms >= 0 ? String(ms) : undefined;
}

export async function readAudioDuration(tx: pg.PoolClient, userId: string, assetId: string) {
 const { rows } = await tx.query<AudioDurationRow>(detailAudioMetadataSql, [assetId, userId]);
 return audioDuration(rows[0]) ?? '';
}

// The caller checks for exactly one resource. Two rows distinguish absence from ambiguity.
export function originalAudioCandidatesSql(assetIdSql: string, userIdSql: string) {
  return `SELECT DISTINCT r.resource_id
  FROM content_asset_resource_refs ref JOIN resources r ON r.resource_id=ref.resource_id
   WHERE ref.content_asset_id=${assetIdSql} AND ref.usage='original' AND r.user_id=${userIdSql}
    AND r.status='ready' AND r.mime_type LIKE 'audio/%' LIMIT 2`;
}

export async function originalAudioResource(tx: pg.PoolClient, userId: string, assetId: string) {
  const { rows } = await tx.query<{ resource_id: string }>(originalAudioCandidatesSql('$1', '$2'), [assetId, userId]);
 return rows.length === 1 ? rows[0]!.resource_id : undefined;
}

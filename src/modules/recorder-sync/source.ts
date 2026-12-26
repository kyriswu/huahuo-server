import type pg from 'pg';
import { DomainError } from '../identity/store.js';

export const RECORDER_SOURCE_KIND = 'recorder_card';

export interface RecordingUpload {
  bindingId: string;
  recordingKey: string;
  durationMs?: number;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function assertRecordingDuration(value: unknown): void {
  if (value !== undefined && !isPositiveSafeInteger(value)) throw new DomainError(400, 'RECORDING_DURATION_INVALID');
}

export function assertRecordingKey(key: string): void {
  // Keep the hardware identifier opaque: no trimming, normalization or truncation.
  if (!key.trim() || Buffer.from(key).toString('utf8') !== key || key.includes('\0') || Buffer.byteLength(key) > 256) {
    throw new DomainError(400, 'RECORDING_KEY_INVALID');
  }
}

export function recorderDevicePrefix(deviceId: string): string {
  return Buffer.from(deviceId).toString('base64url');
}

export function recordingSourceId(deviceId: string, recordingKey: string): string {
  assertRecordingKey(recordingKey);
  return recorderDevicePrefix(deviceId) + '.' + Buffer.from(recordingKey).toString('base64url');
}

function recordingTimeFromKey(key: string): string | null {
  const parts = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/u.exec(key);
  if (!parts || parts[1] === '0000') return null;

  const [, year, month, day, hour, minute, second] = parts;
  const date = `${year}-${month}-${day}`;
  const time = `${hour}:${minute}:${second}`;
  // Round-trip in UTC to reject normalized dates (e.g. February 30) independently of the host timezone.
  const iso = `${date}T${time}.000Z`;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== iso) return null;
  return `${date} ${time}`;
}

export async function recordingArchiveStatus(tx: pg.PoolClient, userId: string, sourceId: string, recordingKey: string) {
  const { rows: [asset] } = await tx.query<{ content_asset_id: string; state: string; resource_id: string | null }>(`
    SELECT a.content_asset_id, a.state, ref.resource_id FROM content_assets a
    LEFT JOIN content_asset_resource_refs ref ON ref.content_asset_id=a.content_asset_id AND ref.usage='original'
    WHERE a.user_id=$1 AND a.source_kind='recorder_card' AND a.source_id=$2
    ORDER BY ref.ref_order LIMIT 1`, [userId, sourceId]);
  if (!asset) return {recordingKey, status: 'not_synced' as const, contentAssetId: null, resourceId: null};
  if (asset.state === 'deleted') return {recordingKey, status: 'deleted' as const, contentAssetId: asset.content_asset_id, resourceId: null};
  return {recordingKey, status: 'synced' as const, contentAssetId: asset.content_asset_id, resourceId: asset.resource_id};
}

export async function listArchivedRecordings(tx: pg.PoolClient, userId: string, deviceId: string) {
  const { rows } = await tx.query<{
    encoded_key: string;
    state: 'active' | 'deleted';
    content_asset_id: string;
    etag: string;
    duration_ms: unknown;
    size_bytes: number | null;
  }>(`
    SELECT split_part(a.source_id, '.', 2) AS encoded_key, a.state, a.content_asset_id, a.etag,
           original.duration_ms, original.size_bytes
    FROM content_assets a
    LEFT JOIN LATERAL (
      SELECT r.meta->'durationMs' AS duration_ms, r.size_bytes::double precision AS size_bytes
      FROM content_asset_resource_refs ref
      JOIN resources r ON r.resource_id = ref.resource_id AND r.user_id = a.user_id
      WHERE ref.content_asset_id = a.content_asset_id AND ref.usage = 'original'
      ORDER BY ref.ref_order LIMIT 1
    ) original ON true
    WHERE a.user_id = $1 AND a.source_kind = 'recorder_card' AND split_part(a.source_id, '.', 1) = $2`,
    [userId, recorderDevicePrefix(deviceId)]);
  return rows.map(row => {
    const recordingKey = Buffer.from(row.encoded_key, 'base64url').toString('utf8');
    return {
      recordingKey,
      contentAssetId: row.content_asset_id,
      etag: row.etag,
      status: row.state === 'deleted' ? 'deleted' as const : 'synced' as const,
      recordedAt: recordingTimeFromKey(recordingKey),
      durationMs: isPositiveSafeInteger(row.duration_ms) ? row.duration_ms : null,
      sizeBytes: isPositiveSafeInteger(row.size_bytes) ? row.size_bytes : null,
    };
  });
}

import type pg from 'pg';
import { tianlaiUrl } from '../../integrations/funasr/tianlai.js';

// Record the observation once, in the transaction that closes the task.
export async function recordTranscriptionLog(tx: pg.PoolClient, taskId: string) {
  await tx.query(`WITH completion AS (SELECT clock_timestamp() AS finished_at)
    INSERT INTO asr_transcription_logs (
      task_id,user_id,asset_id,resource_id,source_resource_id,source_kind,state,error_code,tianlai_error_code,trace_id,
      created_at,accepted_at,finished_at,audio_duration_ms,processing_ms,elapsed_ms,allocation_id,compute_provider,
      compute_device,compute_qos,upload_attempts,recovered,delivery
    )
    SELECT t.id,t.user_id,j.asset_id,j.resource_id,v.source_resource_id,
      CASE WHEN j.link_task_id IS NOT NULL THEN 'link' WHEN v.task_id IS NOT NULL THEN 'video' ELSE 'asset' END,
      t.state,t.error_code,j.tianlai_error_code,t.trace_id,t.created_at,j.gpu_accepted_at,c.finished_at,
      j.receipt_audio_ms,j.receipt_processing_ms,
      greatest(0,round(extract(epoch FROM c.finished_at-t.created_at)*1000)::bigint),
      j.allocation_id,CASE WHEN j.base_url=$2 THEN 'tianlai' WHEN j.ack_pool_key IS NOT NULL THEN 'ack-cpu' ELSE a.provider END,
      CASE WHEN j.ack_pool_key IS NOT NULL THEN 'cpu' ELSE a.compute_device END,
      CASE a.gpu_best_effort WHEN true THEN 'best-effort' WHEN false THEN 'default' END,
      j.upload_attempts+j.prior_upload_attempts,j.gpu_recovered_at IS NOT NULL,j.delivery
    FROM tasks t JOIN funasr_jobs j ON j.task_id=t.id
    LEFT JOIN video_transcription_jobs v ON v.audio_resource_id=j.resource_id AND v.asset_id=j.asset_id
    LEFT JOIN funasr_allocations a ON a.id=j.allocation_id
    CROSS JOIN completion c
    WHERE t.id=$1 AND t.user_id IS NOT NULL AND j.chat_media_kind IS NULL
    ON CONFLICT DO NOTHING`, [taskId, tianlaiUrl]);
}

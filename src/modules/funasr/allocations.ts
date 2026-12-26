import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { FunAsrCompute } from '../../integrations/funasr-compute/index.js';
import { supersedeOpenDeliveriesSql } from '../tasks/lifecycle.js';
import { lock, transaction } from '../identity/store.js';

export interface AssignedJob {
  task_id?: string;
  world_article_id?: string | null;
  gpu_audio_seconds: number | null;
  gpu_accepted_at: Date | null;
}

export async function assignedJobs(client: pg.PoolClient, ids: string[]) {
  if (!ids.length) return [];
  // A committed callback leaves only local work. A pulled result still needs its remote ACK.
  const { rows } = await client.query<AssignedJob & { allocation_id: string }>(`
    SELECT allocation_id,gpu_audio_seconds,gpu_accepted_at,task_id,world_article_id FROM funasr_jobs
    WHERE allocation_id=ANY($1::uuid[]) AND finished_at IS NULL AND delivery IS DISTINCT FROM 'callback'`, [ids]);
  return rows;
}

// A queued P1 reservation can outlive its Redis delivery. The Worker and
// the pool compete for the same task lock. Once claimed, even an uncertain
// upload owns its slot until the existing receipt/recovery path releases it.
export async function yieldWorldReservation(tx:pg.PoolClient, allocationId:string, busy:AssignedJob[]) {
  const ids = busy.filter(j=>j.world_article_id && !j.gpu_accepted_at).map(j=>j.task_id);
  if (!ids.length) return false;
  const {rows:[row]} = await tx.query<{id:string}>(`SELECT t.id FROM tasks t JOIN funasr_jobs j ON j.task_id=t.id
    WHERE t.id=ANY($1::uuid[]) AND j.world_article_id IS NOT NULL AND j.allocation_id=$2
      AND t.state='queued' AND t.external_state='none' AND t.cancel_requested_at IS NULL
      AND j.event_id IS NULL AND j.remote_task_id IS NULL AND j.finished_at IS NULL
      AND j.upload_attempts=0 AND j.gpu_accepted_at IS NULL
    ORDER BY j.gpu_enqueued_at DESC,t.id DESC LIMIT 1 FOR UPDATE OF t,j SKIP LOCKED`,[ids,allocationId]);
  if (!row) return false;
  await tx.query(`UPDATE funasr_jobs SET allocation_id=NULL,base_url=NULL,deadline_at=NULL,gpu_waiting_at=now()
    WHERE task_id=$1`,[row.id]);
  await tx.query("UPDATE tasks SET available_at='infinity' WHERE id=$1",[row.id]);
  await tx.query(supersedeOpenDeliveriesSql,[row.id]);
  busy.splice(busy.findIndex(j=>j.task_id===row.id),1);
  return true;
}

export class FunAsrAllocations {
  constructor(private readonly pool: pg.Pool, private readonly compute: FunAsrCompute,
    private readonly provider: 'fixed' | 'acs', private readonly idleMs: number) {}

  async assign(tx: pg.PoolClient, taskId: string): Promise<string|null> {
    await lock(tx, `funasr-allocations:${this.provider}`);
    const active = await tx.query<{ id: string; gpu_slots: number|null }>("SELECT id,gpu_slots FROM funasr_allocations WHERE provider=$1 AND state='active'", [this.provider]);
    const row = active.rows[0];
    // The fixed service owns its native P0 admission policy. Once background
    // jobs borrow its observed slots, count them under the same allocation lock.
    if (this.provider==='fixed' && row?.gpu_slots) {
      const busy = await assignedJobs(tx,[row.id]);
      if (busy.some(job=>job.world_article_id) && busy.length>=row.gpu_slots &&
          (busy.length>row.gpu_slots || !await yieldWorldReservation(tx,row.id,busy))) return null;
    }
    const id = row?.id ?? randomUUID();
    if (!active.rowCount) await tx.query('INSERT INTO funasr_allocations(id,provider) VALUES($1,$2)', [id, this.provider]);
    await tx.query('UPDATE funasr_jobs SET allocation_id=$2 WHERE task_id=$1', [taskId, id]);
    return id;
  }

  async retire(id: string, client: Pick<pg.Pool, 'query'> = this.pool, lost = false) {
    await client.query(`UPDATE funasr_allocations SET state='releasing',
      pod_end_reason=CASE WHEN $3 AND pod_ready_at IS NOT NULL THEN 'abnormal' ELSE pod_end_reason END,
      pod_ended_at=CASE WHEN $3 AND pod_ready_at IS NOT NULL THEN coalesce(pod_ended_at,clock_timestamp()) ELSE pod_ended_at END
      WHERE id=$1 AND provider=$2 AND (state='active' OR ($3 AND state='releasing' AND pod_ended_at IS NULL))`,
    [id, this.provider, lost]);
  }

  async collect(signal?: AbortSignal) {
    const id = await transaction(this.pool, async tx => {
      await lock(tx, `funasr-allocations:${this.provider}`);
      const releasable = await tx.query<{ id: string }>(`SELECT a.id FROM funasr_allocations a
        WHERE a.provider=$1 AND a.state IN ('active','releasing') AND NOT EXISTS (
          SELECT 1 FROM funasr_jobs j WHERE j.allocation_id=a.id
            AND (j.finished_at IS NULL OR j.finished_at > now()-$2*interval '1 millisecond')
        ) ORDER BY a.created_at LIMIT 1`, [this.provider, this.idleMs]);
      const row = releasable.rows[0];
      if (!row) return;
      await tx.query("UPDATE funasr_allocations SET state='releasing' WHERE id=$1", [row.id]);
      return row.id;
    });
    if (id && await this.compute.release(id, signal) === 'released') {
      await this.pool.query("UPDATE funasr_allocations SET state='released' WHERE id=$1 AND state='releasing'", [id]);
    }
  }
}

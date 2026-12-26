import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { digest } from '../../lib/crypto.js';
import type { WorldCandidate, WorldMaterial } from '../../integrations/collection/types.js';
import { transaction } from '../identity/store.js';
import type { StoragePort } from '../storage/port.js';
import { findUploadedObject, withUploadLock } from '../storage/upload-session.js';
import { audioObjectFromMetadata, prepareImmutableAudioObject, type AudioObject } from '../tasks/audio-object.js';
import { finalizeTaskTx } from '../tasks/lifecycle.js';
import { event, funAsrTaskKind, funAsrTaskReference, newTaskMaxAttempts, type TaskRow } from '../tasks/model.js';
import { mayFetchWorldDetail } from './discovery.js';
import { worldObjectKey, type Lease } from './ledger.js';
import { ensure } from './material.js';
import { WorldProviderError } from './provider.js';

export interface WorldStorage { storage: StoragePort; bucket: string; lockPool?:pg.Pool }
interface Part {
  ordinal: number; part_id: string; object_id: string; bucket: string;
  object_version: string | null; size_bytes: string | null; ready_at: Date | null;
  task_id: string | null; retries: number;
}

const identity = (part:Part) => digest(JSON.stringify([part.object_id,part.part_id,part.bucket]));

async function parts(db:Pick<pg.Pool,'query'>, articleId:number) {
  return (await db.query<Part>('SELECT * FROM world_asr_parts WHERE article_id=$1 ORDER BY ordinal',[articleId])).rows;
}

async function checkSource(lease:Lease, db:Pick<pg.Pool,'query'>) {
  if (!await mayFetchWorldDetail(db,lease.id,lease.item.lease_token)) throw new WorldProviderError('WORLD_SOURCE_PAUSED');
}

// The snapshot contains no playback addresses. A new signed URL may be used
// only for the same ordered set of parts, never for a replacement work.
export async function reserveParts(lease:Lease, bucket:string, candidate:WorldCandidate) {
  const ids = candidate.media.map(p=>p.id);
  if (!ids.length || ids.length>64 || ids.some(id=>!id.trim()) || new Set(ids).size!==ids.length) {
    throw new WorldProviderError('WORLD_MEDIA_INVALID',true);
  }
  const snapshot = {material:{...candidate.material,parts:[]},mediaHash:digest(JSON.stringify([candidate.mediaKey,ids]))};
  return transaction(lease.pool,async tx=>{
    await lease.check(tx);
    await checkSource(lease,tx);
    if (!lease.item.asr_material) {
      await tx.query('UPDATE world_ingest_items SET asr_material=$2 WHERE article_id=$1',[lease.id,snapshot]);
      await tx.query(`INSERT INTO world_asr_parts(article_id,ordinal,part_id,object_id,bucket)
        SELECT $1,n-1,id,gen_random_uuid(),$3 FROM unnest($2::text[]) WITH ORDINALITY AS p(id,n)`,
      [lease.id,ids,bucket]);
    }
    const rows = await parts(tx,lease.id);
    if ((lease.item.asr_material && lease.item.asr_material.mediaHash!==snapshot.mediaHash) ||
      rows.length!==ids.length || rows.some((p,i)=>p.part_id!==ids[i] || p.bucket!==bucket)) {
      throw new WorldProviderError('WORLD_MEDIA_CHANGED',true);
    }
    return rows;
  });
}

async function recordAudio(lease:Lease, part:Part, object:AudioObject) {
  ensure(object.sizeBytes>44,'WORLD_AUDIO_SIZE_INVALID');
  await transaction(lease.pool,async tx=>{
    await lease.check(tx);
    const updated = await tx.query(`UPDATE world_asr_parts SET object_version=$3,size_bytes=$4,ready_at=clock_timestamp()
      WHERE article_id=$1 AND object_id=$2 AND ready_at IS NULL`,
    [lease.id,part.object_id,object.version,object.sizeBytes]);
    ensure(updated.rowCount===1,'WORLD_AUDIO_CHANGED');
  });
}

export async function preparePart(lease:Lease, target:WorldStorage, part:Part,
  generate:(wav:string,directory:string)=>Promise<void>) {
  if (part.ready_at) return;
  const key = worldObjectKey(part.object_id);
  const object = await prepareImmutableAudioObject(target.storage,key,identity(part),lease.signal,generate,
    operation=>withUploadLock(target.lockPool ?? lease.pool,key,async client=>{
      await lease.check(client);
      await checkSource(lease,client);
      return operation();
    },client=>{lease.heartbeatClient=client;}));
  await recordAudio(lease,part,object);
}

// A crash between PUT and the PG receipt can be repaired using HEAD alone.
export async function resumePreparation(lease:Lease, target:WorldStorage) {
  if (!lease.item.asr_material) return false;
  for (const part of await parts(lease.pool,lease.id)) {
    ensure(part.bucket===target.bucket,'WORLD_AUDIO_BUCKET_CHANGED');
    if (part.ready_at) continue;
    const key = worldObjectKey(part.object_id);
    const object = await findUploadedObject(target.storage,key);
    if (!object) return false;
    await recordAudio(lease,part,audioObjectFromMetadata(key,identity(part),object));
  }
  await registerWorldAsr(lease);
  return true;
}

// Waiting work has no Outbox row. Only the pool can turn it into a runnable
// task, atomically with the allocation and its delivery intent.
async function registerPart(tx:pg.PoolClient, articleId:number, part:Part) {
  const taskId = randomUUID();
  const seconds = (Number(part.size_bytes)-44)/32_000;
  await tx.query(`INSERT INTO tasks(id,kind,queue,state,trace_id,max_attempts,external_reference,available_at)
    VALUES($1,$2,'transcription','queued',$1::uuid::text,$3,$4,'infinity')`,
  [taskId,funAsrTaskKind,newTaskMaxAttempts(),funAsrTaskReference(taskId)]);
  await tx.query(`INSERT INTO funasr_jobs(task_id,submission_id,resource_id,world_article_id,
    gpu_enqueued_at,gpu_waiting_at,gpu_audio_seconds)
    VALUES($1,$2,$3,$4,$5,now(),$6)`,
  [taskId,randomUUID(),part.object_id,articleId,part.ready_at,seconds<=21600 ? seconds : null]);
  await tx.query(`UPDATE world_asr_parts SET task_id=$3,retries=retries+($4::boolean)::integer
    WHERE article_id=$1 AND ordinal=$2`,[articleId,part.ordinal,taskId,!!part.task_id]);
  await event(tx,taskId);
}

export async function registerWorldAsr(lease:Lease) {
  await transaction(lease.pool,async tx=>{
    await lease.check(tx);
    await checkSource(lease,tx);
    const rows = await parts(tx,lease.id);
    ensure(rows.length && rows.every(p=>p.ready_at),'WORLD_AUDIO_INCOMPLETE');
    for (const part of rows) if (!part.task_id) await registerPart(tx,lease.id,part);
    await lease.handoff(tx);
  });
}

const retryable = new Set(['FUNASR_TRANSCRIPTION_FAILED','FUNASR_REMOTE_TASK_LOST','FUNASR_TASK_TIMEOUT',
  'FUNASR_RESULT_MISSING','FUNASR_TRANSPORT_FAILED','FUNASR_TIMEOUT','ATTEMPTS_EXHAUSTED']);

export async function worldTranscript(lease:Lease):Promise<WorldMaterial|'waiting_asr'> {
  const snapshot = lease.item.asr_material;
  ensure(snapshot,'WORLD_ASR_MISSING');
  return transaction(lease.pool,async tx=>{
    await lease.check(tx);
    await checkSource(lease,tx);
    const {rows} = await tx.query<Part & {state:string;error_code:string|null;text:string|null;expected:string}>(`
      SELECT p.*,t.state,j.error_code,j.transcript->>'text' AS text,
        (SELECT count(*) FROM world_asr_parts WHERE article_id=$1) AS expected FROM world_asr_parts p
      JOIN tasks t ON t.id=p.task_id JOIN funasr_jobs j ON j.task_id=t.id
        AND j.world_article_id=p.article_id AND j.resource_id=p.object_id
      WHERE p.article_id=$1 ORDER BY p.ordinal`,[lease.id]);
    ensure(rows.length && rows.length===Number(rows[0]!.expected),'WORLD_ASR_MISSING');
    const failed = rows.filter(p=>p.state!=='succeeded');
    if (failed.length) {
      if (failed.some(p=>p.retries>=2 || !retryable.has(p.error_code ?? ''))) {
        throw new WorldProviderError('WORLD_ASR_FAILED',true);
      }
      for (const part of failed) await registerPart(tx,lease.id,part);
      await lease.handoff(tx);
      return 'waiting_asr';
    }
    ensure(rows.every(p=>p.text!==null || p.error_code==='FUNASR_NO_SPEECH'),'WORLD_ASR_MISSING');
    const text = rows.map(p=>p.text).filter(t=>t?.trim()).join('\n\n');
    if (text.length>2_000_000) throw new WorldProviderError('WORLD_TEXT_TOO_LONG',true);
    return {...snapshot.material,parts:text ? [{part:'transcript',origin:'asr',text}] : []};
  });
}

// Queued reservations can also be cancelled before upload. A submitted job finishes through
// the normal receipt path, which also fences publication against withdrawal.
export async function cancelWaitingWorldAsr(lease:Lease) {
  if (!lease.item.asr_material) return;
  await transaction(lease.pool,async tx=>{
    await lease.check(tx);
    const {rows} = await tx.query<TaskRow>(`SELECT t.* FROM world_asr_parts p JOIN tasks t ON t.id=p.task_id
      JOIN funasr_jobs j ON j.task_id=t.id WHERE p.article_id=$1 AND t.state='queued'
        AND j.world_article_id=p.article_id AND j.remote_task_id IS NULL AND j.event_id IS NULL
        AND t.external_state='none' FOR UPDATE OF t,j`,[lease.id]);
    for (const task of rows) {
      await tx.query('UPDATE funasr_jobs SET finished_at=now(),gpu_waiting_at=NULL WHERE task_id=$1',[task.id]);
      await finalizeTaskTx(tx,task,{state:'cancelled'});
    }
  });
}

// No age cutoff. A successful article or confirmed withdrawal is the deletion
// receipt. Failed deletes retain the identity and are retried by maintenance.
export function worldAudioCleaner(pool:pg.Pool,target:WorldStorage) {
  let after:string|null=null;
  return async () => {
    const {rows} = await pool.query<Part & {article_id:string}>(`
      SELECT p.* FROM world_asr_parts p JOIN world_ingest_items i USING(article_id)
      LEFT JOIN tasks t ON t.id=p.task_id
      WHERE p.bucket=$1 AND ($2::uuid IS NULL OR p.object_id>$2)
        AND (i.next_action='idle' OR (i.next_action='blocked' AND i.revoked_at IS NOT NULL))
        AND (p.task_id IS NULL OR t.state IN ('succeeded','failed','cancelled'))
      ORDER BY p.object_id LIMIT 32`,[target.bucket,after]);
    // Continue past persistent object errors. A restart simply scans from the beginning.
    after=rows.length===32 ? rows[31]!.object_id : null;
    const errors:unknown[] = [];
    for (const part of rows) {
      const key = worldObjectKey(part.object_id);
      try {
        await withUploadLock(target.lockPool ?? pool,key,async ()=>{
          const object = await findUploadedObject(target.storage,key);
          if (object) {
            const found = audioObjectFromMetadata(key,identity(part),object);
            ensure(!part.object_version || found.version===part.object_version,'WORLD_AUDIO_CHANGED');
            await target.storage.remove(key,found.version);
          }
        });
        // Serialize final receipts for different parts. The last deletion and
        // clearing the article snapshot must survive a crash together.
        await transaction(pool,async tx=>{
          await tx.query('SELECT article_id FROM world_ingest_items WHERE article_id=$1 FOR UPDATE',[part.article_id]);
          await tx.query('DELETE FROM world_asr_parts WHERE object_id=$1',[part.object_id]);
          await tx.query(`UPDATE world_ingest_items SET asr_material=NULL WHERE article_id=$1
            AND NOT EXISTS (SELECT 1 FROM world_asr_parts WHERE article_id=$1)`,[part.article_id]);
        });
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors,'WORLD_AUDIO_CLEANUP_FAILED');
  };
}

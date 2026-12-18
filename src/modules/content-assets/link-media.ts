import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { LinkError, renderLink, type ResolvedLink } from '../../lib/link-extraction/index.js';
import { BillingService } from '../billing/service.js';
import { enqueueLinkTranscription } from '../funasr/store.js';
import { DomainError, transaction } from '../identity/store.js';
import type { StoragePort } from '../storage/port.js';
import { findUploadedObject, withUploadLock } from '../storage/upload-session.js';
import { audioObjectFromMetadata, prepareLinkMediaObject, type AudioObject } from '../tasks/audio-object.js';
import { deferTaskAttemptTx } from '../tasks/external-continuation.js';
import type { Attempt } from '../tasks/execution.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { hash, type TaskState } from '../tasks/model.js';

interface MediaPart {
  node_index: number;
  resource_id: string;
  output_identity: string;
  output_bucket: string;
  output_version: string | null;
  output_bytes: string | null;
  cleanup_after: Date | null;
  asr_task_id: string | null;
  state: TaskState | null;
  transcript: string | null;
  error_code: string | null;
}

type Resolve = (partIndex?: number) => Promise<ResolvedLink>;

export class LinkMediaJobs {
  private readonly billing: BillingService;
  constructor(private readonly pool: pg.Pool, private readonly config: AppConfig, private readonly storage: StoragePort,
    private readonly prepare = prepareLinkMediaObject) {
    this.billing = new BillingService(pool,config);
  }

  async step(attempt: Attempt, resolve: Resolve, credits?: number, waitForVoiceprint = false) {
    const id = attempt.task.id;
    let snapshot = (await this.pool.query<ResolvedLink>('SELECT platform,title,nodes FROM link_media_imports WHERE link_task_id=$1',[id])).rows[0];
    let fresh: ResolvedLink | undefined;
    if (!snapshot) {
      fresh = await resolve(0);
      if (!fresh.nodes.some(node => node.kind === 'media')) return renderLink(fresh,new Map());
      const bucket = this.config.storageAliyunOss?.bucket;
      if (!bucket || credits === undefined) throw new LinkError('LINK_ASR_UNAVAILABLE');
      snapshot = await this.savePlan(attempt,fresh,bucket);
      if (!snapshot) return;
    }
    if (credits === undefined) throw new LinkError('LINK_ASR_UNAVAILABLE');
    const { rows } = await this.pool.query<MediaPart>(`SELECT p.*,t.state,coalesce(j.error_code,t.error_code) AS error_code,
        CASE WHEN t.state='succeeded' THEN j.transcript->>'text' END AS transcript
      FROM link_media_parts p LEFT JOIN funasr_jobs j ON j.task_id=p.asr_task_id AND j.link_task_id=p.link_task_id
        AND j.resource_id=p.resource_id
      LEFT JOIN tasks t ON t.id=j.task_id AND t.user_id=$2
      WHERE p.link_task_id=$1 ORDER BY p.node_index`,[id,attempt.task.user_id]);
    const texts = new Map<number,string>();
    // Admit one part at a time so a failed or cancelled import never starts subsequent billable work.
    for (const part of rows) {
      if (part.asr_task_id) {
        if (!part.state || part.state === 'cancelled' || part.state === 'failed') {
          throw new DomainError(422,part.error_code ?? 'LINK_TRANSCRIPTION_FAILED');
        }
        if (part.state !== 'succeeded') {
          await this.park(attempt);
          return;
        }
        if (!part.transcript?.trim()) throw new DomainError(422,'FUNASR_NO_SPEECH');
        texts.set(part.node_index,part.transcript);
        continue;
      }
      const output = await this.audioFor(attempt,part,snapshot,resolve,fresh);
      await this.park(attempt,async tx => {
        await tx.query(`UPDATE link_media_parts SET output_version=$2,output_bytes=$3,cleanup_after=now() WHERE resource_id=$1`,
          [part.resource_id,output.version,output.sizeBytes]);
        await enqueueLinkTranscription(tx,{userId:attempt.task.user_id!,traceId:attempt.task.trace_id},
          {linkTaskId:id,resourceId:part.resource_id},credits,this.billing,waitForVoiceprint);
      });
      return;
    }
    return renderLink(snapshot,texts);
  }

  private async savePlan(attempt: Attempt, resolved: ResolvedLink, bucket: string) {
    // Only the original page URL is durable. Signed playback URLs can expire or change on each lookup.
    const plan: ResolvedLink = { ...resolved, nodes: resolved.nodes.map(node => node.kind === 'markdown' ? node :
      { kind:node.kind, id:node.id, format:node.format, ...(node.title && {title:node.title}) }) };
    return transaction(this.pool,async tx => {
      if (!await lockOwnedAttemptTx(tx,attempt)) return;
      const id = attempt.task.id;
      await tx.query('INSERT INTO link_media_imports(link_task_id,platform,title,nodes) VALUES($1,$2,$3,$4)',
        [id,plan.platform,plan.title,JSON.stringify(plan.nodes)]);
      for (const [index,node] of plan.nodes.entries()) {
        if (node.kind !== 'media') continue;
        const resource = randomUUID();
        const identity = hash(JSON.stringify([id,index,node.format,node.id,resource]));
        await tx.query(`INSERT INTO link_media_parts(link_task_id,node_index,resource_id,output_identity,output_bucket)
          VALUES($1,$2,$3,$4,$5)`,[id,index,resource,identity,bucket]);
      }
      return plan;
    });
  }

  private async audioFor(attempt: Attempt, part: MediaPart, snapshot: ResolvedLink, resolve: Resolve, initial?: ResolvedLink): Promise<AudioObject> {
    if (part.output_bucket !== this.config.storageAliyunOss?.bucket) throw new DomainError(409,'AUDIO_STORAGE_MISMATCH');
    if (part.output_version && part.output_bytes) {
      return { objectKey:part.resource_id,version:part.output_version,sizeBytes:Number(part.output_bytes),mimeType:'audio/wav' };
    }
    if (part.cleanup_after) {
      // The process may have died between the PUT and recording its returned version.
      const existing = await findUploadedObject(this.storage,part.resource_id);
      if (existing) return audioObjectFromMetadata(part.resource_id,part.output_identity,existing);
    }
    const fresh = initial ?? await resolve(part.node_index);
    const expected = snapshot.nodes[part.node_index];
    if (expected?.kind !== 'media' || fresh.platform !== snapshot.platform) throw new LinkError('LINK_ACCESS_UNKNOWN');
    // A resumed task can use a different adapter. Require the same ordered plan
    // before combining a completed transcript with any newly fetched audio.
    if (fresh.nodes.length !== snapshot.nodes.length || snapshot.nodes.some((node,index) => {
      const next = fresh.nodes[index];
      if (node.kind === 'markdown') return next?.kind !== 'markdown';
      return next?.kind !== 'media' || node.id !== next.id || node.format !== next.format;
    })) throw new LinkError('LINK_ACCESS_UNKNOWN');
    const current = fresh.nodes[part.node_index];
    if (current?.kind !== 'media') {
      throw new LinkError('LINK_ACCESS_UNKNOWN');
    }
    if (!current.url) throw new LinkError('LINK_MEDIA_URL_UNAVAILABLE');
    return this.prepare({ storageKey:part.resource_id,mediaIdentity:part.output_identity,url:current.url,sources:current.sources },this.storage,
      attempt.signal ?? AbortSignal.timeout(60 * 60_000),operation => withUploadLock(this.pool,part.resource_id,async client => {
        // Mark the possible PUT before issuing it, so even a lost acknowledgement is collectible.
        const owned = await client.query(`WITH owned AS MATERIALIZED (
            SELECT * FROM tasks WHERE id=$1 FOR SHARE
          ) UPDATE link_media_parts p SET cleanup_after=now() FROM owned t
          WHERE p.link_task_id=t.id AND p.resource_id=$2 AND t.state='running' AND t.version=$3
            AND t.attempt_no=$4 AND t.lease_owner=$5 AND t.lease_until>clock_timestamp()`,
        [attempt.task.id,part.resource_id,attempt.version,attempt.attempt,attempt.owner]);
        if (!owned.rowCount) throw new DomainError(409,'LINK_ATTEMPT_SUPERSEDED');
        const object = await operation();
        await client.query('UPDATE link_media_parts SET output_version=$2,output_bytes=$3 WHERE resource_id=$1',
          [part.resource_id,object.version,object.sizeBytes]);
        return object;
      },client => { attempt.heartbeatClient = client; }));
  }

  private async park(attempt: Attempt, apply?: (tx: pg.PoolClient) => Promise<void>) {
    const parked = await transaction(this.pool,async tx => {
      const task = await lockOwnedAttemptTx(tx,attempt);
      if (!task) return false;
      if (apply) await apply(tx);
      await deferTaskAttemptTx(tx,task,attempt,null);
      return true;
    });
    attempt.stepOutcome = parked ? 'deferred' : 'stale';
  }

  async cleanTemporaryAudio(limit: number) {
    const bucket = this.config.storageAliyunOss?.bucket;
    const jobs = await this.pool.query<{resource_id:string}>(`WITH due AS (
        SELECT p.resource_id FROM link_media_parts p JOIN tasks parent ON parent.id=p.link_task_id
        LEFT JOIN tasks child ON child.id=p.asr_task_id
        WHERE (p.cleanup_after<=now() OR (p.cleanup_after='infinity' AND EXISTS (
          SELECT 1 FROM tasks work WHERE work.kind='voiceprint.match-transcript' AND work.external_reference=p.asr_task_id::text
            AND work.state IN ('succeeded','failed','cancelled')))) AND p.output_bucket=$1 AND (
          child.state IN ('succeeded','failed','cancelled') OR
          (p.asr_task_id IS NULL AND parent.state IN ('failed','cancelled')))
          AND NOT EXISTS (SELECT 1 FROM tasks work WHERE work.kind='voiceprint.match-transcript'
            AND work.external_reference=p.asr_task_id::text AND work.state NOT IN ('succeeded','failed','cancelled'))
        ORDER BY p.cleanup_after,p.resource_id LIMIT $2 FOR UPDATE OF p SKIP LOCKED
      ) UPDATE link_media_parts p SET cleanup_after=now()+interval '5 minutes' FROM due
      WHERE p.resource_id=due.resource_id RETURNING p.resource_id`,[bucket,limit]);
    const deferred: string[] = [];
    for (const {resource_id:resource} of jobs.rows) {
      try {
        await withUploadLock(this.pool,resource,async client => {
          const part = (await client.query<{output_version:string|null; output_identity:string; watch:boolean}>(`
            SELECT p.output_identity,p.output_version,parent.updated_at+interval '7 days'>now() AS watch
            FROM link_media_parts p JOIN tasks parent ON parent.id=p.link_task_id
            WHERE p.resource_id=$1 AND p.output_bucket=$2 AND p.cleanup_after IS NOT NULL`,[resource,bucket])).rows[0];
          if (!part) return;
          const object = await findUploadedObject(this.storage,resource);
          if (object) {
            if (object.uploadSessionId !== part.output_identity || (part.output_version && object.version !== part.output_version)) {
              throw new Error('AUDIO_OBJECT_IDENTITY_MISMATCH');
            }
            await this.storage.remove(resource,object.version);
          } else if (part.output_version?.startsWith('oss-version:')) {
            await this.storage.remove(resource,part.output_version);
          } else if (!part.output_version && part.watch) {
            await client.query("UPDATE link_media_parts SET cleanup_after=now()+interval '1 day' WHERE resource_id=$1",[resource]);
            return;
          }
          await client.query('UPDATE link_media_parts SET cleanup_after=NULL WHERE resource_id=$1',[resource]);
        });
      } catch { deferred.push(resource); }
    }
    return deferred;
  }
}

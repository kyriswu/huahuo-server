import type pg from 'pg';
import { LinkError, type LinkResolutionRun, type LinkTranscriptPending, type LinkTranscriptState } from '../../lib/link-extraction/index.js';
import { BillingService } from '../billing/service.js';
import { transaction } from '../identity/store.js';
import type { Attempt } from '../tasks/execution.js';
import { deferTaskAttemptTx } from '../tasks/external-continuation.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import type { ContentAssetService } from './service.js';

const prefix = 'link-transcript:dataxapi:';
const encode = (state:LinkTranscriptState) => prefix + JSON.stringify(state);

function resume(reference:string | null | undefined) {
  if (!reference) return;
  if (!reference.startsWith(prefix)) throw new LinkError('LINK_ACCESS_UNKNOWN');
  const state = JSON.parse(reference.slice(prefix.length)) as LinkTranscriptState;
  if (state.provider!=='dataxapi' || state.platform!=='wechat_channels' || !Number.isSafeInteger(state.started) || !Number.isSafeInteger(state.poll)
    || state.poll<0 || (state.poll>0 && !state.job)) throw new LinkError('LINK_ACCESS_UNKNOWN');
  return state;
}

// Persist the provider choice before submitting billable work. A lost response
// can then be retrieved with the same task/request key even after a switch.
export function linkResolutionRun(assets:ContentAssetService, attempt:Attempt, credits:number):LinkResolutionRun {
  return {
    taskId:attempt.task.id,
    transcript:resume(attempt.task.external_reference),
    async admit(state) {
      await transaction(assets.pool,async tx=>{
        const task = await lockOwnedAttemptTx(tx,attempt);
        if (!task?.user_id || task.cancel_requested_at || task.external_reference || task.reservation_id) {
          throw new LinkError('LINK_ACCESS_UNKNOWN');
        }
        // A legacy media plan may already have charged individual ASR children.
        const existing = await tx.query('SELECT 1 FROM link_media_imports WHERE link_task_id=$1',[task.id]);
        if (existing.rowCount) throw new LinkError('LINK_ACCESS_UNKNOWN');
        await tx.query('UPDATE tasks SET external_reference=$2 WHERE id=$1',[task.id,encode(state)]);
        if (credits>0) {
          if (!assets.config) throw new LinkError('LINK_ASR_UNAVAILABLE');
          const billing = new BillingService(assets.pool,assets.config);
          const reservation = await billing.reserveCreditsTx(tx,{userId:task.user_id,taskId:task.id,
            reservationKey:'link-transcript:'+task.id,requestedCredits:BigInt(credits),ttlMs:86_400_000});
          await tx.query('UPDATE tasks SET reservation_id=$2 WHERE id=$1',[task.id,reservation.reservationId]);
        }
      });
    },
  };
}

export async function parkLinkTranscript(pool:pg.Pool,attempt:Attempt,pending:LinkTranscriptPending) {
  const parked = await transaction(pool,async tx=>{
    const task = await lockOwnedAttemptTx(tx,attempt);
    if (!task || task.cancel_requested_at) return false;
    const current = resume(task.external_reference);
    if (!current || current.platform!==pending.state.platform || current.poll+1!==pending.state.poll) {
      throw new LinkError('LINK_ACCESS_UNKNOWN');
    }
    await tx.query('UPDATE tasks SET external_reference=$2 WHERE id=$1',[task.id,encode(pending.state)]);
    await deferTaskAttemptTx(tx,task,attempt,pending.delayMs,'queued');
    return true;
  });
  attempt.stepOutcome = parked ? 'deferred' : 'stale';
  return false;
}

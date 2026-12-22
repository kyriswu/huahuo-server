import type { AckCpuComputeConfig } from '../../integrations/funasr-compute/config.js';
import type { FunAsrNodePoolStore } from '../funasr/node-pool-store.js';
import { transaction } from '../identity/store.js';
import type { AckNodePoolCoordinator } from '../processing-nodes/ack-pool-coordinator.js';
import type { Lease } from './ledger.js';
import { WorldProviderError } from './provider.js';

export interface WorldAckCapacity {
  store: FunAsrNodePoolStore;
  settings: AckCpuComputeConfig;
  coordinator: AckNodePoolCoordinator;
}

/** One CPU slot per live ingestion lease, including sequential multipart videos. */
export async function admitWorldAudio(lease: Lease, ack: WorldAckCapacity): Promise<void> {
  const { store, settings, coordinator } = ack;
  if (!store.worldEnabled) throw new WorldProviderError('WORLD_ASR_DISABLED', true);
  const reserve = () => transaction(lease.pool, async tx => {
    lease.signal.throwIfAborted();
    if (!await store.tryLockTransaction(tx)) return 'busy';
    const state = await store.read(tx);
    const ready = state.readyAt && state.maxConcurrency !== null && state.desiredOperation === null;
    const slots = Math.min(state.maxConcurrency ?? 0, settings.submissionConcurrency ?? Infinity);
    // Exclude our own reservation on re-entry. The token check below prevents
    // replacing a newer lease, even if the old worker resumes after expiry.
    const active = !!ready && (await store.counts(tx, lease.id)).active < slots;
    const result = await tx.query(`UPDATE public.world_ingest_items
      SET pending_plan=coalesce(pending_plan,'{}'::jsonb) || $3::jsonb
      WHERE article_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()
        AND revoked_at IS NULL AND next_action NOT IN ('idle','blocked','revoke')`,
    [lease.id, lease.item.lease_token, { world_ack: { pool: store.key, lease: lease.item.lease_token, active } }]);
    if (!result.rowCount) throw new Error('WORLD_LEASE_LOST');
    if (active && state.idleSince) await store.markBusy(tx);
    return active ? 'active' : ready ? 'busy' : 'cold';
  });
  let status = await reserve();
  if (status === 'cold') {
    // Demand must be committed before the coordinator checks it on its own connection.
    await coordinator.collect(lease.signal);
    status = await reserve();
  }
  if (status !== 'active') throw new WorldProviderError('WORLD_ASR_WAITING');
}

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { idempotent } from '../../lib/idempotency.js';
import { assertScope, DomainError, lock, transaction, type Scope } from '../identity/store.js';

export type RecorderMode = 'auto' | 'manual';
export interface RecorderBinding {
  bindingId: string;
  deviceId: string;
  bindingCode: string | null;
  modelCode: string | null;
  displayName: string | null;
  transferMode: RecorderMode;
  generationMode: RecorderMode;
  transcriptionLanguage: string;
  boundAt: string;
  updatedAt: string;
  membershipRedemptionEligible?: boolean;
}

export interface BindRecorderInput {
  deviceId: string;
  transferMode?: RecorderMode;
  bindingCode?: string;
}

export interface UpdateRecorderInput {
  displayName?: string;
  transferMode?: RecorderMode;
  generationMode?: RecorderMode;
  transcriptionLanguage?: 'auto';
}

type BindingRow = Omit<RecorderBinding, 'boundAt' | 'updatedAt'> & { boundAt: Date; updatedAt: Date };
const columns = `binding_id AS "bindingId", device_id AS "deviceId", model_code AS "modelCode",
  binding_code AS "bindingCode",
  display_name AS "displayName", transfer_mode AS "transferMode", generation_mode AS "generationMode",
  transcription_language AS "transcriptionLanguage", bound_at AS "boundAt", updated_at AS "updatedAt"`;

function view(row: BindingRow): RecorderBinding {
  return { ...row, boundAt: row.boundAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}

export function checkDeviceId(deviceId: unknown): asserts deviceId is string {
  if (typeof deviceId !== 'string' || !deviceId || deviceId.trim() !== deviceId || Buffer.byteLength(deviceId) > 128
      || Buffer.from(deviceId).toString('utf8') !== deviceId || /\p{Cc}/u.test(deviceId)) {
    throw new DomainError(400, 'RECORDER_DEVICE_ID_INVALID');
  }
}

/** A shared row lock makes a cloud write and a concurrent unbind observe a single binding lifetime. */
export async function requireActiveRecorderBinding(tx: pg.PoolClient, userId: string, bindingId: string, lockForWrite = false) {
  const { rows: [row] } = await tx.query<BindingRow>(`SELECT ${columns} FROM recorder_bindings
    WHERE user_id=$1 AND binding_id=$2 AND unbound_at IS NULL ${lockForWrite ? 'FOR SHARE' : ''}`, [userId, bindingId]);
  if (!row) throw new DomainError(404, 'RECORDER_BINDING_NOT_FOUND');
  return view(row);
}

/** Pin the active binding while a card request issued with just the SN is being handled. */
export async function requireActiveRecorderByDevice(tx: pg.PoolClient, userId: string, deviceId: string) {
  checkDeviceId(deviceId);
  const { rows: [row] } = await tx.query<BindingRow>(`SELECT ${columns} FROM recorder_bindings
    WHERE user_id=$1 AND device_id=$2 AND unbound_at IS NULL FOR SHARE`, [userId, deviceId]);
  if (!row) throw new DomainError(404, 'RECORDER_BINDING_NOT_FOUND');
  return view(row);
}

async function currentOwner(tx: pg.PoolClient, deviceId: string) {
  const { rows: [row] } = await tx.query<{user_id: string; binding_id: string}>(`SELECT user_id, binding_id FROM recorder_bindings
    WHERE device_id=$1 AND unbound_at IS NULL FOR UPDATE`, [deviceId]);
  return row;
}

export class RecorderBindingService {
  constructor(
    private readonly pool: pg.Pool,
    private readonly secret: string,
    private readonly membershipRedemptionEnabled = false,
  ) {}

  private async withRedemptionEligibility(tx: pg.PoolClient, bindings: RecorderBinding[]) {
    if (!this.membershipRedemptionEnabled || bindings.length === 0) return bindings;
    const { rows } = await tx.query<{ device_id: string }>(`
      SELECT device_id FROM recorder_redemption_codes WHERE device_id=ANY($1::text[]) AND grant_id IS NULL`,
    [bindings.map(binding => binding.deviceId)]);
    const eligible = new Set(rows.map(row => row.device_id));
    return bindings.map(binding => ({ ...binding, membershipRedemptionEligible: eligible.has(binding.deviceId) }));
  }

  async list(scope: Scope, deviceId?: string) {
    if (deviceId !== undefined) checkDeviceId(deviceId);
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const args = deviceId === undefined ? [scope.userId] : [scope.userId, deviceId];
      const { rows } = await tx.query<BindingRow>(`SELECT ${columns} FROM recorder_bindings
        WHERE user_id=$1 AND unbound_at IS NULL ${deviceId === undefined ? '' : 'AND device_id=$2'}
        ORDER BY bound_at DESC, binding_id`, args);
      return { items: await this.withRedemptionEligibility(tx, rows.map(view)) };
    });
  }

  async status(scope: Scope, deviceId: string) {
    checkDeviceId(deviceId);
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const result = await tx.query(`SELECT 1 FROM recorder_bindings
        WHERE device_id=$1 AND unbound_at IS NULL LIMIT 1`, [deviceId]);
      return { isBound: result.rowCount === 1 };
    });
  }

  async bind(scope: Scope, input: BindRecorderInput, key: string): Promise<RecorderBinding> {
    const { deviceId, transferMode, bindingCode } = input;
    checkDeviceId(deviceId);
    if (bindingCode !== undefined && (!bindingCode.trim() || Buffer.byteLength(bindingCode) > 256
        || Buffer.from(bindingCode).toString('utf8') !== bindingCode || /\p{Cc}/u.test(bindingCode))) {
      throw new DomainError(400, 'RECORDER_BINDING_CODE_INVALID');
    }
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await lock(tx, 'recorder-bind:' + deviceId);
      const owner = await currentOwner(tx, deviceId);
      if (owner && owner.user_id !== scope.userId) throw new DomainError(409, 'RECORDER_ALREADY_BOUND');
      const request = bindingCode === undefined ? { deviceId, transferMode } : { deviceId, transferMode, bindingCode };
      const response = await idempotent(tx, this.secret, scope.userId, 'recorder.bind', key, request, async () => {
        if (owner) {
          if (bindingCode !== undefined) {
            await tx.query(`UPDATE recorder_bindings SET binding_code=$2, updated_at=clock_timestamp()
              WHERE binding_id=$1 AND binding_code IS DISTINCT FROM $2`, [owner.binding_id, bindingCode]);
          }
          return { bindingId: owner.binding_id };
        }
        if (!transferMode) throw new DomainError(400, 'RECORDER_TRANSFER_MODE_REQUIRED');
        if (bindingCode === undefined) throw new DomainError(400, 'RECORDER_BINDING_CODE_REQUIRED');
        const bindingId = randomUUID();
        await tx.query(`INSERT INTO recorder_bindings (binding_id,user_id,device_id,binding_code,transfer_mode)
          VALUES($1,$2,$3,$4,$5)`, [bindingId, scope.userId, deviceId, bindingCode, transferMode]);
        return { bindingId };
      });
      // A request replay must never advertise a historical binding as active.
      const binding = await requireActiveRecorderBinding(tx, scope.userId, response.bindingId, true);
      const [eligible] = await this.withRedemptionEligibility(tx, [binding]);
      return eligible!;
    });
  }

  async update(scope: Scope, bindingId: string, patch: UpdateRecorderInput, key: string) {
    if (patch.displayName !== undefined && /\p{Cc}/u.test(patch.displayName)) throw new DomainError(400, 'RECORDER_DISPLAY_NAME_INVALID');
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const response = await idempotent(tx, this.secret, scope.userId, 'recorder.update', key, { bindingId, patch }, async () => {
        const { rows: [row] } = await tx.query<BindingRow>(`UPDATE recorder_bindings SET
          display_name=COALESCE($3,display_name), transfer_mode=COALESCE($4,transfer_mode),
          generation_mode=COALESCE($5,generation_mode), transcription_language=COALESCE($6,transcription_language),
          updated_at=clock_timestamp()
          WHERE binding_id=$1 AND user_id=$2 AND unbound_at IS NULL RETURNING ${columns}`,
        [bindingId, scope.userId, patch.displayName?.trim(), patch.transferMode, patch.generationMode, patch.transcriptionLanguage]);
        if (!row) throw new DomainError(404, 'RECORDER_BINDING_NOT_FOUND');
        return view(row);
      });
      const current = await requireActiveRecorderBinding(tx, scope.userId, bindingId, true);
      return { ...response, bindingCode: current.bindingCode };
    });
  }

  async unbind(scope: Scope, bindingId: string, key: string) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      return idempotent(tx, this.secret, scope.userId, 'recorder.unbind', key, { bindingId }, async () => {
        const { rows: [row] } = await tx.query<{unbound_at: Date}>(`UPDATE recorder_bindings
          SET unbound_at=statement_timestamp(), updated_at=statement_timestamp()
          WHERE binding_id=$1 AND user_id=$2 AND unbound_at IS NULL RETURNING unbound_at`, [bindingId, scope.userId]);
        if (!row) throw new DomainError(404, 'RECORDER_BINDING_NOT_FOUND');
        return { bindingId, unboundAt: row.unbound_at.toISOString() };
      });
    });
  }
}

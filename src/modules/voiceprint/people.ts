import { maxCandidates } from '../../integrations/voiceprint/store.js';
import { lockRoster, revokePerson } from './roster.js';
import type { VoiceprintMatching } from './matching.js';
import { lockMembershipTx } from '../membership/account.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type pg from 'pg';
import { idempotent } from '../../lib/idempotency.js';
import { resolveTraceId } from '../../lib/trace.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import type { ResourceClaims } from '../storage/resource-claims.js';
import { attachResource } from '../storage/references.js';
import { enqueueIntent, event, newTaskMaxAttempts, taskDto, type TaskRow } from '../tasks/model.js';
import {
  enrollmentKind, enrollmentReference, people, voiceprintEnabled,
  verifyTarget, type Enrollment, type EnrollmentTarget, type Person,
} from './model.js';

function personDto(person: Person) {
  return { personId: person.person_id, isSelf: person.is_self, displayName: person.display_name, version: person.version };
}

export function voiceprintName(value: string) {
  const name = value.trim();
  if (!name || [...name].length > 128 || /[\p{Cc}\uD800-\uDFFF]/u.test(name)) {
    throw new DomainError(400, 'VOICEPRINT_NAME_INVALID');
  }
  return name;
}

export class Voiceprints {
  constructor(private readonly pool: pg.Pool, private readonly claims: ResourceClaims,
    private readonly secret: string, private readonly billingPolicyVersion: string, private readonly consentVersion?: string,
    private readonly matching?: VoiceprintMatching) {}

  private async effective(userId: string, enabled: boolean) {
    if (!enabled || !this.matching) return false;
    try {
      return Boolean((await this.matching.authorizedRoster(userId)).candidates.length);
    } catch {
      return false;
    }
  }

  async list(scope: Scope) {
    const list = await transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const enabled = await voiceprintEnabled(tx, scope.userId);
      const items = (await people(tx, scope.userId)).map(personDto);
      return { eligible: true, enabled, count: items.length, limit: maxCandidates, items };
    });
    return { ...list, effective: list.count > 0 && await this.effective(scope.userId, list.enabled) };
  }

  async settings(scope: Scope, enabled: boolean, key: string) {
    const result = await this.mutate(scope, 'settings', key, { enabled }, async tx => {
      if (enabled) await lockMembershipTx(tx, scope.userId, this.billingPolicyVersion);
      await tx.query('UPDATE account_memberships SET voiceprint_enabled=$2 WHERE user_id=$1 AND voiceprint_enabled<>$2',
        [scope.userId, enabled]);
      return { enabled };
    });
    return { enabled: result.enabled, effective: await this.effective(scope.userId, result.enabled) };
  }

  async enroll(scope: Scope, input: Enrollment, target: EnrollmentTarget, key: string) {
    const resourceId = input.resourceId.toLowerCase();
    const admit = () => this.mutate(scope, 'enroll', key, { ...input, resourceId, target }, async tx => {
      if (!this.consentVersion) throw new DomainError(503, 'VOICEPRINT_SERVICE_UNAVAILABLE');
      if (input.consentVersion !== this.consentVersion) throw new DomainError(400, 'VOICEPRINT_CONSENT_INVALID');
      verifyTarget(await people(tx, scope.userId), target);
      await this.claims.ensure(tx, scope, undefined, [resourceId], undefined, 'voiceprint');
      const taskId = randomUUID(), inputId = randomUUID();
      const personId = 'personId' in target ? target.personId : randomUUID();
      await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',
        [inputId, scope.userId, JSON.stringify({ ...input, resourceId, target: { ...target, personId } })]);
      const { rows: [task] } = await tx.query<TaskRow>(`
        INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,input_id,max_attempts)
        VALUES($1,$2,$3,'voiceprint','queued',$4,$5,$6) RETURNING *`,
      [taskId, scope.userId, enrollmentKind, resolveTraceId(scope.traceId), inputId, newTaskMaxAttempts()]);
      await attachResource(tx, scope.userId, resourceId, enrollmentReference, taskId);
      await enqueueIntent(tx, taskId);
      await event(tx, taskId);
      return { task: taskDto(task!) };
    });
    // Retry receipt-store outages outside the transaction and its account/upload locks.
    for (const wait of [500, 1500, 3000]) {
      try { return await admit(); }
      catch (error) {
        if (!(error instanceof DomainError) || error.code !== 'UPLOAD_STORE_UNAVAILABLE') throw error;
      }
      await delay(wait);
    }
    return admit();
  }

  rename(scope: Scope, personId: string, version: string, displayName: string, key: string) {
    return this.mutate(scope, 'rename', key, { personId, version, displayName }, async tx => {
      const list = await people(tx, scope.userId);
      verifyTarget(list, { personId, version });
      const previous = list.find(person => person.person_id === personId)!;
      if (previous.display_name === displayName) return personDto(previous);
      const { rows: [person] } = await tx.query<Person>(`
        UPDATE voiceprint_people SET display_name=$3,version=version+1,updated_at=now()
        WHERE person_id=$1 AND user_id=$2 RETURNING person_id,is_self,display_name,version`,
      [personId, scope.userId, displayName]);
      return personDto(person!);
    });
  }

  remove(scope: Scope, personId: string, version: string, key: string) {
    return this.mutate(scope, 'delete', key, { personId, version }, async tx => {
      const list = await people(tx, scope.userId);
      verifyTarget(list, { personId, version });
      await revokePerson(tx, scope.userId, personId);
      return { personId, count: list.length - 1 };
    });
  }

  private mutate<T>(scope: Scope, operation: string, key: string, input: unknown, apply: (tx: pg.PoolClient) => Promise<T>) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      return idempotent(tx, this.secret, scope.userId, 'voiceprint.' + operation, key, input, async () => {
        await this.claims.lockAccount(tx, scope);
        await lockRoster(tx, scope.userId);
        return apply(tx);
      });
    });
  }
}

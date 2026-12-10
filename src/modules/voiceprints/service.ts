import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { idempotent } from '../../lib/idempotency.js';
import { resolveTraceId } from '../../lib/trace.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import type { ResourceClaims } from '../storage/resource-claims.js';
import { attachResource } from '../storage/references.js';
import { enqueueIntent, event, newTaskMaxAttempts, taskDto, type TaskRow } from '../tasks/model.js';
import {
  enrollmentKind, enrollmentReference, maxVoiceprints, membership, people, requireVoiceprintMembership,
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
    private readonly secret: string, private readonly consentVersion?: string) {}

  list(scope: Scope) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const state = await membership(tx, scope.userId);
      const items = (await people(tx, scope.userId)).map(personDto);
      return { ...state, effective: state.eligible && state.enabled && items.length > 0,
        count: items.length, limit: maxVoiceprints, items };
    });
  }

  settings(scope: Scope, enabled: boolean, key: string) {
    return this.mutate(scope, 'settings', key, { enabled }, async tx => {
      const state = await membership(tx, scope.userId, true);
      if (enabled) requireVoiceprintMembership(state.eligible);
      if (enabled !== state.enabled) {
        await tx.query('UPDATE account_memberships SET voiceprint_enabled=$2 WHERE user_id=$1', [scope.userId, enabled]);
      }
      return { enabled, effective: enabled && state.eligible && (await people(tx, scope.userId)).length > 0 };
    });
  }

  enroll(scope: Scope, input: Enrollment, target: EnrollmentTarget, key: string) {
    const resourceId = input.resourceId.toLowerCase();
    return this.mutate(scope, 'enroll', key, { ...input, resourceId, target }, async tx => {
      if (!this.consentVersion) throw new DomainError(503, 'VOICEPRINT_SERVICE_UNAVAILABLE');
      if (input.consentVersion !== this.consentVersion) throw new DomainError(400, 'VOICEPRINT_CONSENT_INVALID');
      requireVoiceprintMembership((await membership(tx, scope.userId, true)).eligible);
      verifyTarget(await people(tx, scope.userId), target);
      await this.claims.ensure(tx, scope, undefined, [resourceId], undefined, 'voiceprint');
      const taskId = randomUUID(), inputId = randomUUID();
      await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',
        [inputId, scope.userId, JSON.stringify({ ...input, resourceId, target })]);
      const { rows: [task] } = await tx.query<TaskRow>(`
        INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,input_id,max_attempts)
        VALUES($1,$2,$3,'content','queued',$4,$5,$6) RETURNING *`,
      [taskId, scope.userId, enrollmentKind, resolveTraceId(scope.traceId), inputId, newTaskMaxAttempts()]);
      await attachResource(tx, scope.userId, resourceId, enrollmentReference, taskId);
      await enqueueIntent(tx, taskId);
      await event(tx, taskId);
      return { task: taskDto(task!) };
    });
  }

  rename(scope: Scope, personId: string, version: string, displayName: string, key: string) {
    return this.mutate(scope, 'rename', key, { personId, version, displayName }, async tx => {
      const list = await people(tx, scope.userId);
      verifyTarget(list, { personId, version });
      const previous = list.find(person => person.person_id === personId)!;
      if (previous.display_name === displayName) return personDto(previous);
      const { rows: [person] } = await tx.query<Person>(`
        UPDATE voiceprints SET display_name=$3,version=version+1,updated_at=now()
        WHERE person_id=$1 AND user_id=$2 RETURNING person_id,is_self,display_name,version`,
      [personId, scope.userId, displayName]);
      return personDto(person!);
    });
  }

  remove(scope: Scope, personId: string, version: string, key: string) {
    return this.mutate(scope, 'delete', key, { personId, version }, async tx => {
      const list = await people(tx, scope.userId);
      verifyTarget(list, { personId, version });
      await tx.query('DELETE FROM voiceprints WHERE person_id=$1 AND user_id=$2', [personId, scope.userId]);
      return { personId, count: list.length - 1 };
    });
  }

  private mutate<T>(scope: Scope, operation: string, key: string, input: unknown, apply: (tx: pg.PoolClient) => Promise<T>) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      return idempotent(tx, this.secret, scope.userId, 'voiceprint.' + operation, key, input, async () => {
        await this.claims.lockAccount(tx, scope);
        return apply(tx);
      });
    });
  }
}

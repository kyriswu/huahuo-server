import { maxCandidates } from '../../integrations/voiceprint/store.js';
import type pg from 'pg';
import { DomainError } from '../../lib/domain-error.js';

export const enrollmentKind = 'voiceprint.enroll';
export const enrollmentReference = 'voiceprint_enrollment';

export interface Enrollment {
  resourceId: string;
  consentVersion: string;
}
export type EnrollmentTarget =
  | { isSelf: boolean; displayName: string }
  | { personId: string; version: string };

export interface Person {
  person_id: string;
  is_self: boolean;
  display_name: string;
  version: string;
}

export async function membership(tx: pg.PoolClient | pg.Pool, userId: string, write = false) {
  const { rows: [row] } = await tx.query<{ eligible: boolean; enabled: boolean }>(`
    SELECT (level_code IN ('pro','max') AND status IN ('active','grace_period')
      AND coalesce(expires_at > clock_timestamp(), false)) AS eligible, voiceprint_enabled AS enabled
    FROM account_memberships WHERE user_id=$1 ${write ? 'FOR UPDATE' : ''}`, [userId]);
  return row ?? { eligible: false, enabled: false };
}

export function requireVoiceprintMembership(eligible: boolean) {
  if (!eligible) throw new DomainError(403, 'VOICEPRINT_MEMBERSHIP_REQUIRED');
}

export async function people(tx: pg.PoolClient, userId: string) {
  return (await tx.query<Person>(`
    SELECT person_id,is_self,display_name,version FROM voiceprint_people
    WHERE user_id=$1 ORDER BY is_self DESC,created_at,person_id`, [userId])).rows;
}

export function verifyTarget(list: Person[], target: EnrollmentTarget) {
  if ('version' in target) {
    const person = list.find(row => row.person_id === target.personId);
    if (!person) throw new DomainError(404, 'VOICEPRINT_NOT_FOUND');
    if (person.version !== target.version) throw new DomainError(412, 'VOICEPRINT_VERSION_MISMATCH');
    return;
  }
  if (target.isSelf && list.some(row => row.is_self)) throw new DomainError(409, 'VOICEPRINT_SELF_EXISTS');
  if (list.length >= maxCandidates) throw new DomainError(409, 'VOICEPRINT_LIMIT_REACHED');
}

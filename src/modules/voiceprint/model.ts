import { maxCandidates } from '../../integrations/voiceprint/store.js';
import type pg from 'pg';
import { DomainError } from '../../lib/domain-error.js';

export const enrollmentKind = 'voiceprint.enroll';
export const voiceprintMatchKind = 'voiceprint.match-transcript';
export const enrollmentReference = 'voiceprint_enrollment';
export const voiceprintMatchTimeoutMs = 60_000;

export function voiceprintMatchTimeLeft(createdAt: Date, now: Date) {
  return Math.max(0, voiceprintMatchTimeoutMs - Math.max(0, now.getTime() - createdAt.getTime()));
}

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

export async function voiceprintEnabled(tx: pg.PoolClient | pg.Pool, userId: string) {
  const { rows: [row] } = await tx.query<{ voiceprint_enabled: boolean }>(
    'SELECT voiceprint_enabled FROM account_memberships WHERE user_id=$1', [userId]);
  return row?.voiceprint_enabled ?? false;
}

/** Check the durable roster before admitting optional recognition work. */
export async function hasVoiceprintCandidates(tx: pg.PoolClient, userId: string, consentVersion: string) {
  return Boolean((await tx.query(`SELECT 1 FROM voiceprint_templates t JOIN voiceprint_people p USING (user_id,person_id)
    JOIN account_memberships m ON m.user_id=t.user_id AND m.voiceprint_enabled
    JOIN users u ON u.id=t.user_id AND u.status='active' AND u.deleted_at IS NULL
    WHERE t.user_id=$1 AND t.state='active' AND p.consent_version=$2 LIMIT 1`, [userId, consentVersion])).rowCount);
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

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { maxCandidates, type TemplateRef, type TemplateStore } from '../../integrations/voiceprint/store.js';
import { assertScope, DomainError, lock, transaction, type Scope } from '../identity/store.js';

export const lockRoster = (tx: pg.PoolClient, userId: string) => lock(tx, `voiceprint-roster:${userId}`);

export async function revokePerson(tx: pg.PoolClient, userId: string, personId: string) {
  await tx.query(`UPDATE voiceprint_templates SET state='retired',
    cleanup_after=CASE WHEN state='active' OR model_id IS NULL THEN clock_timestamp() ELSE cleanup_after END
    WHERE user_id=$1 AND person_id=$2 AND state IN ('active','pending')`, [userId, personId]);
  await tx.query('DELETE FROM voiceprint_people WHERE user_id=$1 AND person_id=$2', [userId, personId]);
}

export interface RegistrationOwner {
  userId: string;
  authorize(tx: pg.PoolClient): Promise<void>;
}

export class VoiceprintRoster {
  constructor(private readonly pool: pg.Pool, private readonly store: Pick<TemplateStore, 'remove'>) {}

  async begin(scope: RegistrationOwner, personId: string) {
    return transaction(this.pool, async tx => {
      await scope.authorize(tx);
      await lockRoster(tx, scope.userId);
      const id = randomUUID();
      await tx.query(`INSERT INTO voiceprint_templates(template_id,user_id,person_id,state,cleanup_after)
        VALUES ($1,$2,$3,'pending',clock_timestamp()+interval '5 minutes')`, [id, scope.userId, personId]);
      return id;
    });
  }

  async stage(scope: RegistrationOwner, id: string, modelId: string) {
    await transaction(this.pool, async tx => {
      await scope.authorize(tx);
      const changed = await tx.query(`UPDATE voiceprint_templates
        SET model_id=$3,cleanup_after=clock_timestamp()+interval '2 minutes'
        WHERE template_id=$1 AND user_id=$2 AND state='pending' AND cleanup_after>clock_timestamp()`,
      [id, scope.userId, modelId]);
      if (!changed.rowCount) throw new DomainError(409, 'VOICEPRINT_ENROLLMENT_SUPERSEDED');
    });
  }

  async publish(tx: pg.PoolClient, userId: string, personId: string, modelId: string, id: string) {
    await lockRoster(tx, userId);
    const pending = await tx.query(`SELECT 1 FROM voiceprint_templates
      WHERE template_id=$1 AND user_id=$2 AND person_id=$3 AND model_id=$4
        AND state='pending' AND cleanup_after>clock_timestamp() FOR UPDATE`, [id, userId, personId, modelId]);
    if (!pending.rowCount) throw new DomainError(409, 'VOICEPRINT_ENROLLMENT_SUPERSEDED');
    const roster = await this.read(tx, userId, modelId);
    const previous = roster.find(template => template.personId === personId);
    if (roster.length >= maxCandidates && !previous) throw new DomainError(409, 'VOICEPRINT_LIMIT_REACHED');
    if (previous) await tx.query(`UPDATE voiceprint_templates SET state='retired',cleanup_after=clock_timestamp()
      WHERE template_id=$1`, [previous.id]);
    await tx.query("UPDATE voiceprint_templates SET state='active',cleanup_after=NULL WHERE template_id=$1", [id]);
  }

  async abandon(userId: string, personId: string, id: string, modelId: string | undefined, uploadFinished: boolean) {
    // A sweep may already have removed this row while Milvus was still writing.
    await this.pool.query(`INSERT INTO voiceprint_templates(template_id,user_id,person_id,model_id,state,cleanup_after)
      VALUES ($1,$2,$3,$4::varchar,'retired',
        clock_timestamp()+CASE WHEN $4::varchar IS NULL OR $5::boolean THEN interval '0' ELSE interval '2 minutes' END)
      ON CONFLICT (template_id) DO UPDATE SET state='retired',cleanup_after=excluded.cleanup_after
      WHERE voiceprint_templates.state IN ('pending','retired')`, [id, userId, personId, modelId ?? null, uploadFinished]);
  }

  async revoke(scope: Scope, personId: string) {
    await transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await lockRoster(tx, scope.userId);
      await revokePerson(tx, scope.userId, personId);
    });
  }

  async read(db: pg.Pool | pg.PoolClient, userId: string, modelId: string, people?: readonly string[]) {
    const { rows } = await db.query<TemplateRef>(`SELECT template_id::text AS id,person_id AS "personId"
      FROM voiceprint_templates WHERE user_id=$1 AND model_id=$2 AND state='active'
        AND ($3::text[] IS NULL OR person_id=ANY($3)) ORDER BY template_id`, [userId, modelId, people ?? null]);
    return rows;
  }

  async confirm(tx: pg.PoolClient, userId: string, modelId: string, expected: readonly TemplateRef[], people?: readonly string[]) {
    await lockRoster(tx, userId);
    const current = await this.read(tx, userId, modelId, people);
    return current.length === expected.length && current.every((template, index) => template.id === expected[index]?.id);
  }

  async revokeDeletedAccounts() {
    const { rows } = await this.pool.query<{ user_id: string }>(`
      SELECT DISTINCT t.user_id FROM voiceprint_templates t LEFT JOIN users u ON u.id=t.user_id
      WHERE t.state<>'retired' AND (u.id IS NULL OR u.deleted_at IS NOT NULL OR u.status='deleted') LIMIT 50`);
    for (const { user_id: userId } of rows) {
      await transaction(this.pool, async tx => {
        await lockRoster(tx, userId);
        if ((await tx.query("SELECT 1 FROM users WHERE id=$1 AND deleted_at IS NULL AND status<>'deleted'", [userId])).rowCount) return;
        await tx.query(`UPDATE voiceprint_templates SET state='retired',
          cleanup_after=CASE WHEN state='active' OR model_id IS NULL THEN clock_timestamp() ELSE cleanup_after END
          WHERE user_id=$1 AND state<>'retired'`, [userId]);
        await tx.query('DELETE FROM voiceprint_people WHERE user_id=$1', [userId]);
      });
    }
  }

  async cleanup(userId?: string, personId?: string) {
    const { rows } = await this.pool.query<{ template_id: string; model_id: string | null; cleanup_after: string }>(`
      WITH due AS (
        SELECT template_id FROM voiceprint_templates WHERE cleanup_after<=clock_timestamp()
          AND ($1::uuid IS NULL OR user_id=$1) AND ($2::text IS NULL OR person_id=$2)
        ORDER BY cleanup_after,template_id LIMIT 50 FOR UPDATE SKIP LOCKED
      )
      UPDATE voiceprint_templates t SET state='retired' FROM due WHERE t.template_id=due.template_id
      RETURNING t.template_id,t.model_id,t.cleanup_after::text`, [userId ?? null, personId ?? null]);
    if (!rows.length) return;
    await this.store.remove(rows.filter(row => row.model_id !== null).map(row => row.template_id));
    await this.pool.query(`DELETE FROM voiceprint_templates t
      USING unnest($1::uuid[], $2::timestamptz[]) AS done(id,cleanup_after)
      WHERE t.template_id=done.id AND t.cleanup_after=done.cleanup_after AND t.state='retired'`,
      [rows.map(row => row.template_id), rows.map(row => row.cleanup_after)]);
  }
}

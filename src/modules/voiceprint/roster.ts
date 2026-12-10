import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { maxCandidates, type TemplateRef, type TemplateStore } from '../../integrations/voiceprint/store.js';
import { assertScope, DomainError, lock, transaction, type Scope } from '../identity/store.js';

const lockRoster = (tx: pg.PoolClient, userId: string) => lock(tx, `voiceprint-roster:${userId}`);

export class VoiceprintRoster {
  constructor(private readonly pool: pg.Pool, private readonly store: Pick<TemplateStore, 'remove'>) {}

  async begin(scope: Scope, personId: string) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await lockRoster(tx, scope.userId);
      await tx.query(`UPDATE voiceprint_templates SET state='retired'
        WHERE user_id=$1 AND person_id=$2 AND state='pending'`, [scope.userId, personId]);
      const id = randomUUID();
      await tx.query(`INSERT INTO voiceprint_templates(template_id,user_id,person_id,state,cleanup_after)
        VALUES ($1,$2,$3,'pending',clock_timestamp()+interval '5 minutes')`, [id, scope.userId, personId]);
      return id;
    });
  }

  async stage(scope: Scope, id: string, modelId: string) {
    await transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const changed = await tx.query(`UPDATE voiceprint_templates
        SET model_id=$3,cleanup_after=clock_timestamp()+interval '2 minutes'
        WHERE template_id=$1 AND user_id=$2 AND state='pending' AND cleanup_after>clock_timestamp()`,
      [id, scope.userId, modelId]);
      if (!changed.rowCount) throw new DomainError(409, 'VOICEPRINT_ENROLLMENT_SUPERSEDED');
    });
  }

  async publish(scope: Scope, personId: string, modelId: string, id: string) {
    await transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await lockRoster(tx, scope.userId);
      const roster = await this.read(tx, scope.userId, modelId);
      const previous = roster.find(template => template.personId === personId);
      if (roster.length >= maxCandidates && !previous) throw new DomainError(409, 'VOICEPRINT_LIMIT_REACHED');
      if (previous) await tx.query(`UPDATE voiceprint_templates SET state='retired',cleanup_after=clock_timestamp()
        WHERE template_id=$1`, [previous.id]);
      const changed = await tx.query(`UPDATE voiceprint_templates SET state='active',cleanup_after=NULL
        WHERE template_id=$1 AND user_id=$2 AND state='pending' AND cleanup_after>clock_timestamp()`, [id, scope.userId]);
      if (!changed.rowCount) throw new DomainError(409, 'VOICEPRINT_ENROLLMENT_SUPERSEDED');
    });
  }

  async abandon(userId: string, id: string, uploadFinished: boolean) {
    await this.pool.query(`UPDATE voiceprint_templates SET state='retired',
      cleanup_after=CASE WHEN $3 OR model_id IS NULL THEN clock_timestamp() ELSE cleanup_after END
      WHERE template_id=$1 AND user_id=$2 AND state IN ('pending','retired')`, [id, userId, uploadFinished]);
  }

  async revoke(scope: Scope, personId: string) {
    await transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await lockRoster(tx, scope.userId);
      await tx.query(`UPDATE voiceprint_templates SET state='retired',
        cleanup_after=CASE WHEN state='active' OR model_id IS NULL THEN clock_timestamp() ELSE cleanup_after END
        WHERE user_id=$1 AND person_id=$2 AND state IN ('active','pending')`, [scope.userId, personId]);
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

  async cleanup(userId?: string, personId?: string) {
    const { rows } = await this.pool.query<{ template_id: string; model_id: string | null }>(`
      WITH due AS (
        SELECT template_id FROM voiceprint_templates WHERE cleanup_after<=clock_timestamp()
          AND ($1::uuid IS NULL OR user_id=$1) AND ($2::text IS NULL OR person_id=$2)
        ORDER BY cleanup_after,template_id LIMIT 50 FOR UPDATE SKIP LOCKED
      )
      UPDATE voiceprint_templates t SET state='retired' FROM due WHERE t.template_id=due.template_id
      RETURNING t.template_id,t.model_id`, [userId ?? null, personId ?? null]);
    if (!rows.length) return;
    await this.store.remove(rows.filter(row => row.model_id !== null).map(row => row.template_id));
    await this.pool.query("DELETE FROM voiceprint_templates WHERE template_id=ANY($1::uuid[]) AND state='retired'",
      [rows.map(row => row.template_id)]);
  }
}

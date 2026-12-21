import type pg from 'pg';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';

type Dimension = 'deep_positioning' | 'language_style';
type Document = { markdown: string; sourceThreadId: string };
type Receipt = { version: number; updatedAt: Date };

// SQL identifiers are selected exclusively from constants, never from a request.
function columnPrefix(dimension: Dimension) {
  if (dimension === 'deep_positioning') return 'deep_positioning';
  if (dimension === 'language_style') return 'language_style';
  throw new DomainError(400, 'INVALID_TWIN_DIMENSION');
}

export class DigitalTwin {
  constructor(private readonly pool: pg.Pool) {}

  async read(scope: Scope, dimension: Dimension) {
    const key = columnPrefix(dimension);
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const { rows } = await tx.query<Document & Receipt>(`
        SELECT ${key}_markdown AS markdown, ${key}_source_thread_id AS "sourceThreadId",
               ${key}_version AS version, ${key}_updated_at AS "updatedAt"
        FROM user_digital_twins WHERE user_id=$1 AND ${key}_version > 0`, [scope.userId]);
      return { dimension, document: rows[0] ?? null };
    });
  }

  async save(scope: Scope, input: Document & { dimension: Dimension }) {
    const key = columnPrefix(input.dimension);
    if (!input.markdown.trim() || !input.sourceThreadId.trim() || input.markdown.includes('\0')
        || input.sourceThreadId.includes('\0')) throw new DomainError(400, 'INVALID_TWIN_DOCUMENT');
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope, input.sourceThreadId, true);
      // Update just one dimension under the row lock. A retry keeps the original receipt.
      const { rows } = await tx.query<Receipt>(`
        INSERT INTO user_digital_twins AS twin
          (user_id, ${key}_markdown, ${key}_source_thread_id, ${key}_version, ${key}_updated_at)
        VALUES ($1, $2, $3, 1, clock_timestamp())
        ON CONFLICT (user_id) DO UPDATE SET
          ${key}_markdown=$2, ${key}_source_thread_id=$3,
          ${key}_version=twin.${key}_version+1, ${key}_updated_at=clock_timestamp()
        WHERE (twin.${key}_markdown, twin.${key}_source_thread_id) IS DISTINCT FROM ($2, $3)
        RETURNING ${key}_version AS version, ${key}_updated_at AS "updatedAt"`,
      [scope.userId, input.markdown, input.sourceThreadId]);
      const receipt = rows[0] ?? (await tx.query<Receipt>(`
        SELECT ${key}_version AS version, ${key}_updated_at AS "updatedAt"
        FROM user_digital_twins WHERE user_id=$1`, [scope.userId])).rows[0]!;
      return { dimension: input.dimension, ...receipt };
    });
  }
}

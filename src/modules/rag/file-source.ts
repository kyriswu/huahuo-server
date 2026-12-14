import type pg from 'pg';
import { digest } from '../../lib/crypto.js';

export interface FileSourceScope {
  user_id: string;
  workspace_id: string;
  source_key: string;
}

export function fileSourceKey(url: string, resourceId?: string): string {
  return resourceId ? `resource:${resourceId}` : `url:${digest(url)}`;
}

export function fileSourceValues(source: FileSourceScope) {
  return [source.user_id, source.workspace_id, source.source_key];
}

/** Allocation and publication share one short, workspace-scoped transaction lock. */
export async function lockFileSource(tx: pg.PoolClient, source: FileSourceScope): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
    [JSON.stringify(['rag.source', ...fileSourceValues(source)])]);
}

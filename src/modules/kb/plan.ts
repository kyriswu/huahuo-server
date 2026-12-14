import { digest } from '../../lib/crypto.js';
import type { KbDraft } from './split.js';
import type { KbBuild } from './types.js';

export interface StoredChunk {
  ordinal: number;
  point_id: string;
  source_start: number;
  source_end: number;
  content_hash: string;
  input_hash?: string;
  index_status: string;
}

export function identifyChunks(build: KbBuild, drafts: readonly KbDraft[]) {
  const occurrences = new Map<string, number>();
  return drafts.map(draft => {
    const key = draft.contentHash + draft.inputHash;
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    const pointId = digest(JSON.stringify([
      build.source_type, build.source_id, build.snapshot.pointIdentityHash ?? build.config_hash, key, occurrence,
    ]));
    return { draft, pointId };
  });
}

export function matchesStoredChunk(
  row: StoredChunk, expected: ReturnType<typeof identifyChunks>[number], hybrid: boolean,
): boolean {
  const { draft, pointId } = expected;
  return row.ordinal === draft.ordinal && row.point_id === pointId
    && row.source_start === draft.start && row.source_end === draft.end
    && row.content_hash === draft.contentHash && (!hybrid || row.input_hash === draft.inputHash);
}

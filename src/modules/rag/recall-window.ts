import type { RecallHit } from '../../lib/search-index/types.js';

export type RecallKind = 'dense' | 'keyword';
export type RecallStop = 'satisfied' | 'exhausted' | 'window' | 'time_reserve' | 'origin_bytes' | 'source_budget';

const maxWindow = 1000;

interface Window {
  kind: RecallKind;
  size: number;
}
interface Branch extends Window {
  hits?: RecallHit[];
}

/** Each branch retains its latest global prefix. Only full windows can expand. */
export class RecallWindows {
  private readonly branches: Branch[];
  rounds = 0;
  requestedCandidates = 0;

  constructor(initial: readonly [Window] | readonly [Window,Window]) {
    this.branches = initial.map(branch => ({ ...branch, size: Math.min(branch.size, maxWindow) }));
  }

  hits() { return this.branches.map(branch => branch.hits ?? []); }

  async advance(recall: (kind: RecallKind, limit: number) => Promise<RecallHit[]>): Promise<RecallStop | undefined> {
    // Try a small refill first, then grow faster to avoid rereading short prefixes.
    // With at most two branches and a 1,000 limit, the largest total is 2 × (499 + 998 + 1,000).
    const growth = this.rounds === 1 ? 2 : 4;
    const plan = this.branches.flatMap(branch => {
      if (!branch.hits) return [{ branch, size: branch.size }];
      if (branch.hits.length < branch.size || branch.size === maxWindow) return [];
      return [{ branch, size: Math.min(branch.size * growth, maxWindow) }];
    });
    if (!plan.length) return this.branches.some(branch => branch.hits?.length === maxWindow) ? 'window' : 'exhausted';
    this.rounds++;
    this.requestedCandidates += plan.reduce((total, step) => total + step.size, 0);
    const results = await Promise.all(plan.map(({ branch, size }) => recall(branch.kind, size)));
    for (const [i, { branch, size }] of plan.entries()) {
      branch.hits = results[i]!.slice(0, size);
      branch.size = size;
    }
  }
}

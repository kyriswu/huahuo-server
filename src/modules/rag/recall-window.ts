import type { RecallHit } from '../../lib/search-index/types.js';

export type RecallKind = 'dense' | 'keyword';
export type RecallStop = 'satisfied' | 'exhausted' | 'window' | 'candidate_budget' | 'time_reserve' | 'origin_bytes' | 'source_budget';

const maxWindow = 1000;
const maxRounds = 11;
const maxRequestedCandidates = 5000;

interface Branch {
  kind: RecallKind;
  size: number;
  hits?: RecallHit[];
}

/** Each branch retains its latest global prefix. Only full windows can expand. */
export class RecallWindows {
  private readonly branches: Branch[];
  rounds = 0;
  requestedCandidates = 0;

  constructor(initial: ReadonlyArray<{kind: RecallKind; size: number}>) {
    this.branches = initial.map(branch => ({ ...branch, size: Math.min(branch.size, maxWindow) }));
  }

  hits() { return this.branches.map(branch => branch.hits ?? []); }

  async advance(recall: (kind: RecallKind, limit: number) => Promise<RecallHit[]>): Promise<RecallStop | undefined> {
    const plan = this.branches.flatMap(branch => {
      if (!branch.hits) return [{ branch, size: branch.size }];
      if (branch.hits.length < branch.size || branch.size === maxWindow) return [];
      return [{ branch, size: Math.min(branch.size * 2, maxWindow) }];
    });
    if (!plan.length) return this.branches.some(branch => branch.hits?.length === maxWindow) ? 'window' : 'exhausted';
    const candidates = plan.reduce((total, step) => total + step.size, 0);
    if (this.rounds === maxRounds || this.requestedCandidates + candidates > maxRequestedCandidates) return 'candidate_budget';
    this.rounds++;
    this.requestedCandidates += candidates;
    const results = await Promise.all(plan.map(({ branch, size }) => recall(branch.kind, size)));
    for (const [i, { branch, size }] of plan.entries()) {
      branch.hits = results[i]!.slice(0, size);
      branch.size = size;
    }
  }
}

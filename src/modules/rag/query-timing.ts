import { performance } from 'node:perf_hooks';
import type { EmbeddingAttempt } from '../../integrations/embedding.js';
import type { RerankFallback } from './search.js';
import type { RecallStop } from './recall-window.js';
import type { ApplicationMetrics } from '../../plugins/metrics.js';
import { tracedOperation } from '../../observability/telemetry.js';

export type QueryStage = 'auth' | 'admission' | 'pg_scope' | 'index_ready' | 'embedding' | 'index_search' | 'pg_hydrate' | 'rerank' | 'pg_recheck' | 'images';
type QueryLimit = 'overload' | 'deadline' | 'disconnect' | 'origin_bytes' | 'images' | 'recall_window' | 'recall_budget';
type QueryMetrics=Pick<ApplicationMetrics,'recordRagStage'|'recordRagOperation'|'recordRagFallback'|'recordRagLimit'>;

/** One per request; no query, content, user identifiers or credentials. */
export class SearchQueryTiming {
  readonly startedAt = performance.now();
  private readonly durations: Partial<Record<QueryStage, number>> = {};
  private readonly limits = new Set<QueryLimit>();
  originBytes = 0;
  recallScope?: 'account' | 'source_ids' | 'workspace' | 'empty';
  recallRounds = 0;
  recallCandidates = 0;
  recallStop?: RecallStop;
  limited(reason: QueryLimit) { this.limits.add(reason); }
  readonly embeddingAttempts: EmbeddingAttempt[] = [];
  fallback?: RerankFallback;
  async measure<T>(stage: QueryStage, operation: () => Promise<T>): Promise<T> {
    const at = performance.now();
    try { return await tracedOperation('rag.stage',{'rag.stage':stage},operation); }
    finally { this.durations[stage] = (this.durations[stage] ?? 0) + performance.now() - at; }
  }
  snapshot() {
    return { totalMs: performance.now() - this.startedAt, stages: { ...this.durations }, embeddingAttempts: this.embeddingAttempts.map(attempt => ({ ...attempt })), embeddingAttemptCount:this.embeddingAttempts.length,rerankFallback: this.fallback ?? null,rerankFallbackCount:this.fallback?1:0,
      limits: [...this.limits], originBytes: this.originBytes,
      recall: {scope:this.recallScope??null,rounds:this.recallRounds,requestedCandidates:this.recallCandidates,stop:this.recallStop??null} };
  }
  serverTiming(): string {
    return [...Object.entries(this.durations).map(([stage, duration]) => `${stage};dur=${duration.toFixed(2)}`),
      `embedding_attempts;desc="${this.embeddingAttempts.length}"`,`rerank_fallback;desc="${this.fallback ? 1 : 0}"`].join(', ');
  }
  record(metrics:QueryMetrics,sourceType:string,statusCode:number):void{
    const snapshot=this.snapshot();
    try{
      metrics.recordRagOperation(`${sourceType}_query`,statusCode<400?'success':'failure',snapshot.totalMs/1000);
      for(const [stage,duration]of Object.entries(snapshot.stages))metrics.recordRagStage(stage,duration/1000);
      for(const attempt of this.embeddingAttempts)metrics.recordRagOperation('embedding_attempt',attempt.succeeded?'success':'failure',attempt.durationMs/1000);
      if(this.fallback)metrics.recordRagFallback(this.fallback);
      for(const reason of this.limits)metrics.recordRagLimit(reason);
    }catch{/* Observability must never change the completed query's response. */}
  }
}

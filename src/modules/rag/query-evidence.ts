import type { AppConfig } from '../../config/config.js';
import { digest } from '../../lib/crypto.js';
import { kbImages, type KbImage } from '../../lib/kb-images.js';
import type { RecallHit } from '../../lib/search-index/types.js';
import { readSourceBody, type KbPublishedBuild, type KbPublishedChunk } from '../kb/read.js';
import { maxImageScanChars, maxQueryImages, OriginBudgetError, type RagRequestBudget } from './query-budget.js';

export type SearchUnit = 'chunk' | 'asset';
export interface RankedCandidate { hit: RecallHit; row: KbPublishedChunk; build: KbPublishedBuild }
export interface ProvenCandidate extends RankedCandidate { content: string; images: KbImage[] }
const maxSources = 256;

/** Keep verified excerpts. A wider window can add sources without retaining canonical bodies. */
export class RagEvidence {
  private readonly loaded = new Set<string>();
  private readonly proofs = new Map<string, Pick<ProvenCandidate,'content'|'images'>>();
  get sourceLimited() { return this.loaded.size >= maxSources; }

  constructor(
    private readonly config: AppConfig,
    private readonly budget: RagRequestBudget,
    private readonly unit: SearchUnit,
    private readonly readBatch: (ids: string[], byteLimit: number) => Promise<KbPublishedBuild[]>,
    private readonly runOrigin: (read: () => Promise<void>) => Promise<void>,
  ) {}

  async prepare(candidates: RankedCandidate[], wanted: number): Promise<ProvenCandidate[]> {
    const byBuild = new Map<string, RankedCandidate[]>();
    for (const candidate of candidates) {
      const group = byBuild.get(candidate.build.id);
      if (group) group.push(candidate);
      else byBuild.set(candidate.build.id,[candidate]);
    }
    for (;;) {
      this.budget.check();
      const sources = new Map<string, KbPublishedBuild>(), seen = new Set<string>(), chosen: ProvenCandidate[] = [];
      for (const candidate of candidates) {
        const {row,build} = candidate;
        const key = this.unit === 'asset' ? build.source_id : row.point_id;
        if (seen.has(key)) continue;
        const proof = this.proofs.get(row.point_id);
        if (proof) chosen.push({...candidate,...proof});
        else {
          if (this.loaded.has(build.id) || (!sources.has(build.id) && this.loaded.size + sources.size >= maxSources)) continue;
          if (!this.budget.remainingOriginBytes()) { this.budget.originLimited = true; continue; }
          sources.set(build.id, build);
        }
        seen.add(key);
        if (seen.size === wanted) break;
      }
      if (!sources.size) return chosen;
      await this.load([...sources.values()], byBuild, this.unit === 'asset' ? 1 : wanted);
    }
  }

  private async load(sources: KbPublishedBuild[], byBuild: Map<string,RankedCandidate[]>, excerptsPerBuild: number) {
    const groups: Array<{file:boolean;ids:string[]}> = [];
    for (const source of sources) {
      const file = source.source_type === 'file', last = groups.at(-1);
      this.loaded.add(source.id);
      if (last?.file === file) last.ids.push(source.id);
      else groups.push({file,ids:[source.id]});
    }
    await this.runOrigin(async () => {
      for (const {ids} of groups) {
        this.budget.check();
        const bytes = this.budget.remainingOriginBytes();
        if (!bytes) { this.budget.originLimited = true; break; }
        const bodies = await this.readBatch(ids, bytes);
        for (const body of bodies) if (body.source_body != null) this.budget.spendOrigin(Buffer.byteLength(body.source_body));
        const byId = new Map(bodies.map(body => [body.id,body]));
        for (const id of ids) {
          this.budget.check();
          const body = byId.get(id);
          if (!body) continue;
          if (body.source_body == null && ((body.source_bytes ?? 0) > 0 || (body.source_uri && !this.budget.remainingOriginBytes()))) {
            this.budget.originLimited = true;
            continue;
          }
          if (body.source_body == null && !body.source_uri) continue;
          try {
            const source = await readSourceBody(this.config, body.content_hash, {content:body.source_body,uri:body.source_uri},
              { signal:this.budget.signal,onBytes:bytes=>this.budget.spendOrigin(bytes) });
            this.budget.check();
            this.collect(source, byBuild.get(id)!, excerptsPerBuild);
          } catch (error) {
            const reason = error as {message?:string;code?:string;name?:string};
            if (!(error instanceof OriginBudgetError) && reason?.message !== 'KB_BODY_CHANGED'
              && reason?.code !== 'ENOENT' && reason?.name !== 'NoSuchKey') throw error;
          }
        }
      }
    });
  }

  private collect(source: string, candidates: RankedCandidate[], limit: number) {
    let images: KbImage[] = [];
    if (this.unit === 'chunk' && /<kbimage\b/iu.test(source)) {
      if (source.length <= maxImageScanChars) images = kbImages(source);
      else this.budget.imageLimited = true;
    }
    let count = 0;
    for (const {hit,row} of candidates) {
      if (row.source_start < 0 || row.source_end > source.length || row.source_start >= row.source_end) continue;
      const raw = source.slice(row.source_start, row.source_end);
      if (digest(raw) !== row.content_hash || (hit.content !== undefined && raw !== hit.content)) continue;
      const visible = images.filter(image=>image.nodeStart<row.source_end&&image.nodeEnd>row.source_start);
      if (visible.length > maxQueryImages) this.budget.imageLimited = true;
      // Copy the exact UTF-16 span so an excerpt cannot retain the whole source string.
      this.proofs.set(row.point_id, {
        content:Buffer.from(raw,'utf16le').toString('utf16le'),
        images:visible.slice(0,maxQueryImages).map(image=>({...image,alt:Buffer.from(image.alt.slice(0,512)).toString('utf8')})),
      });
      if (++count === limit) break;
    }
  }
}

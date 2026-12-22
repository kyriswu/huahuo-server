import type { AppConfig } from '../../config/config.js';
import { kbImages, type KbImage } from '../../lib/kb-images.js';
import { imageNoteGroups, tableHeaders } from '../../lib/document-processing/chunk-structure.js';
import type { RecallHit } from '../../lib/search-index/types.js';
import { readSourceBody, type KbPublishedBuild, type KbPublishedChunk } from '../kb/read.js';
import { maxImageScanChars, maxQueryImages, OriginBudgetError, type RagRequestBudget } from './query-budget.js';

export type SearchUnit = 'chunk' | 'asset';
export interface RankedCandidate { hit: RecallHit; row: KbPublishedChunk; build: KbPublishedBuild }
export interface EvidenceContext {content:string;sourceStart:number;sourceEnd:number;}
interface Excerpt { content: string; images: KbImage[]; context?:EvidenceContext }

export async function readQueryExcerpts(candidates: RankedCandidate[], unit: SearchUnit, needsContent: boolean,
  config: AppConfig, budget: RagRequestBudget, readBatch: (ids: string[], bytes: number) => Promise<KbPublishedBuild[]>,
  runOrigin: (read: () => Promise<void>) => Promise<void>) {
  const excerpts = new Map<string, Excerpt>();
  const byBuild = new Map<string, RankedCandidate[]>();
  for (const candidate of candidates) {
    const { build, hit } = candidate;
    if (!needsContent || (build.plain_index_text && hit.content !== undefined)) {
      excerpts.set(hit.chunkKey, {content: needsContent ? hit.content! : '', images: []});
      continue;
    }
    const group = byBuild.get(build.id);
    if (group) group.push(candidate);
    else byBuild.set(build.id, [candidate]);
  }
  if (byBuild.size) await runOrigin(async () => {
    const bodies = await readBatch([...byBuild.keys()], budget.remainingOriginBytes());
    for (const body of bodies) if (body.source_body != null) budget.spendOrigin(Buffer.byteLength(body.source_body));
    const byId = new Map(bodies.map(body => [body.id, body]));
    for (const [id, group] of byBuild) {
      budget.check();
      const body = byId.get(id);
      if (!body) continue;
      if (body.source_body == null && (body.source_bytes || (body.source_uri && !budget.remainingOriginBytes()))) {
        budget.originLimited = true;
        continue;
      }
      if (body.source_body == null && !body.source_uri) continue;
      let source: string;
      try {
        source = body.source_body ?? await readSourceBody(config, body.content_hash, {uri: body.source_uri},
          {signal: budget.signal, onBytes: bytes => budget.spendOrigin(bytes)});
      } catch (error) {
        const reason = error as {message?: string; code?: string; name?: string};
        if (error instanceof OriginBudgetError || reason.message === 'KB_BODY_CHANGED' || reason.code === 'ENOENT' || reason.name === 'NoSuchKey') continue;
        throw error;
      }
      let images: KbImage[] = [];
      if (unit === 'chunk' && /<kbimage\b/iu.test(source)) {
        if (source.length <= maxImageScanChars) images = kbImages(source);
        else budget.imageLimited = true;
      }
      const photoGroups=body.asset_kind==='image'?imageNoteGroups(source,images):[];
      const tables=unit==='chunk'&&body.source_type==='content_asset'&&source.length<=maxImageScanChars
        ?tableHeaders(source):[];
      for (const {row} of group) {
        if (row.source_start < 0 || row.source_start >= row.source_end || row.source_end > source.length) continue;
        const visible = photoGroups.length
          ?photoGroups.filter(photo=>photo.start<row.source_end&&photo.end>row.source_start).map(photo=>photo.image)
          :images.filter(image => image.nodeStart < row.source_end && image.nodeEnd > row.source_start);
        const header=tables.find(t=>row.source_start<t.tableEnd&&row.source_end>t.tableStart
          && !(row.source_start<=t.start&&row.source_end>=t.end) && t.end-t.start<=2048);
        if (visible.length > maxQueryImages) budget.imageLimited = true;
        // Copy a small excerpt independently of a potentially large file body.
        excerpts.set(row.point_id, {
          content: Buffer.from(source.slice(row.source_start, row.source_end), 'utf16le').toString('utf16le'),
          images: visible.slice(0, maxQueryImages).map(image => ({...image, alt: Buffer.from(image.alt.slice(0,512)).toString('utf8')})),
          ...(header?{context:{content:source.slice(header.start,header.end),sourceStart:header.start,sourceEnd:header.end}}:{}),
        });
      }
    }
  });
  return candidates.flatMap(candidate => {
    const excerpt = excerpts.get(candidate.hit.chunkKey);
    return excerpt ? [{...candidate, ...excerpt}] : [];
  });
}

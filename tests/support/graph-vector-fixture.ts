import type { GraphVectorIndex, IndexSource } from '../../src/modules/asset-graph/vector-index.js';
import { evidenceSnippets, type SemanticItem } from '../../src/modules/asset-graph/matcher.js';

// The fixture supplies candidate rows. The real processor still checks ownership,
// current sources and evidence in PostgreSQL before any reviewer sees a pair.
export function graphVectorFixture(): GraphVectorIndex {
  const rows = new Map<string, {source: IndexSource; vectors: number[][]; items: SemanticItem[]}>();
  return {
    async embed(items) { return items.map(() => [1]); },
    async write(source, vectors, items) { rows.set(source.generation, {source, vectors, items}); },
    async read(source) {
      const row = rows.get(source.generation);
      return {vectors: row?.vectors ?? [], keywordsIndexed: !!row?.items.length};
    },
    async nearest(key) {
      return [...rows.values()].filter(({source}) => source.userId === key.userId && source.assetId !== key.assetId)
        .flatMap(({source, vectors}) => vectors.map((_,slot) => ({
          assetId:source.assetId,version:source.version,generation:source.generation,slot,distance:0,
        }))).slice(0,24);
    },
    async keywords(key, terms) {
      return [...rows.values()].filter(({source, items}) => source.userId === key.userId && source.assetId !== key.assetId
        && items.flatMap(evidenceSnippets).some(evidence => terms.some(term => evidence.toLowerCase().includes(term))))
        .map(({source}) => ({assetId: source.assetId, version: source.version, generation: source.generation, slot: 0}))
        .slice(0, 12);
    },
    async remove(generations) { for (const id of generations) rows.delete(id); },
  };
}

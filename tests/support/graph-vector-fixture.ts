import type { GraphVectorIndex, IndexSource } from '../../src/modules/asset-graph/vector-index.js';
import type { SemanticItem } from '../../src/modules/asset-graph/matcher.js';

// The fixture supplies candidate rows. The real processor still checks ownership,
// current sources and evidence in PostgreSQL before any reviewer sees a pair.
export function graphVectorFixture(distance = 0): GraphVectorIndex {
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
          assetId:source.assetId,version:source.version,generation:source.generation,slot,distance,
        }))).slice(0,69);
    },
    async keywords() { return []; },
    async remove(generations) { for (const id of generations) rows.delete(id); },
  };
}

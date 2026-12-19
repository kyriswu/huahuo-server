import type { GraphVectorIndex, IndexSource } from '../../src/modules/asset-graph/vector-index.js';

// The fixture supplies candidate rows. The real processor still checks ownership,
// current sources and evidence in PostgreSQL before any reviewer sees a pair.
export function graphVectorFixture(): GraphVectorIndex {
  const rows = new Map<string, {source: IndexSource; vectors: number[][]}>();
  return {
    async embed(items) { return items.map(() => [1]); },
    async write(source, vectors) { rows.set(source.generation, {source, vectors}); },
    async read(source) { return rows.get(source.generation)?.vectors ?? []; },
    async nearest(key) {
      return [...rows.values()].filter(({source}) => source.userId === key.userId && source.assetId !== key.assetId)
        .flatMap(({source, vectors}) => vectors.map((_,slot) => ({
          assetId:source.assetId,version:source.version,generation:source.generation,slot,distance:0,
        }))).slice(0,24);
    },
    async remove(generations) { for (const id of generations) rows.delete(id); },
  };
}

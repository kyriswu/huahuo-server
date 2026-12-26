export interface AssetGraphNode {
  assetId: string;
  title: string;
  excerpt?: string | null;
  kind?: string;
  createdAt?: string;
}

export interface AssetGraphEdge {
  sourceId: string;
  targetId: string;
  displayPriority?: 1 | 2 | 3;
  evidence?: string | null;
}

export interface AssetGraphData {
  nodes: readonly AssetGraphNode[];
  edges: readonly AssetGraphEdge[];
}

export interface AssetGraphLayoutSnapshot {
  topology: string;
  positions: readonly (readonly [number, number, number, number])[];
}

export interface AssetGraphOptions {
  onBack?: () => void;
  onAssetOpen?: (assetId: string) => void;
  onRefresh?: () => void;
  modal?: boolean;
  initialLayout?: AssetGraphLayoutSnapshot;
}

export interface AssetGraphView {
  setData(data: AssetGraphData): void;
  destroy(): void;
}

export function mountAssetGraph(
  container: HTMLElement,
  data?: AssetGraphData,
  options?: AssetGraphOptions,
): AssetGraphView;

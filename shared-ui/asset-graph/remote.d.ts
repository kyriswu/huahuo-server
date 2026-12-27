import type { AssetGraphOptions } from './component.js';

export interface AssetGraphCredentials {
  jwt: string;
  clientHeaders?: Partial<Record<'clientversion' | 'timezone' | 'devicename', string>>;
}

export interface RemoteAssetGraphOptions extends Pick<AssetGraphOptions, 'onBack' | 'modal' | 'initialLayout'> {
  getCredentials(reason: 'initial' | 'expired'): AssetGraphCredentials | Promise<AssetGraphCredentials>;
  onAssetOpen?(assetId: string): void | { refresh: boolean } | Promise<void | { refresh: boolean }>;
  cancelOpen?(): void;
  onTitleChange?(title: string): void;
  onProjectionChange?(flat: boolean): void;
  fetch?: typeof globalThis.fetch;
}

export interface RemoteAssetGraph {
  /** 样式就绪且首轮请求已处理。接口失败时组件显示相应提示。 */
  ready: Promise<boolean>;
  refresh(): Promise<void>;
  destroy(): void;
}

export function mountRemoteAssetGraph(
  container: HTMLElement,
  options: RemoteAssetGraphOptions,
): RemoteAssetGraph;

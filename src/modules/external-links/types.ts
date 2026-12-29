import type { Source } from '../../integrations/data-providers/catalog.js';

export interface WorkIdentity {
  platform: Source;
  itemId?: string;
}

export interface LinkTarget extends WorkIdentity {
  partId?: string;
  sourceUrl: string;
  scope: string;
}

export type ProbeResult =
  | {status:'available'; itemId:string; partId?:string; verifiedUrl?:string}
  | {status:'expired' | 'unavailable'; reason?:'timeout'|'network_or_page'|'unverified'};

export type LinkProbe = (target:LinkTarget, url:string, signal:AbortSignal) => Promise<ProbeResult>;
export type Lookup = (target:WorkIdentity, signal:AbortSignal) => Promise<string | undefined>;

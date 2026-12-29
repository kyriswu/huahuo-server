import type { Source } from '../../integrations/data-providers/catalog.js';

export interface LinkReference {
  sourceType: 'article' | 'asset';
  sourceId: string;
  topicId?: string;
}

// Only a trusted source reader may create a target. An imported short URL
// can acquire its item ID on the first successful page verification.
export interface LinkTarget {
  platform: Source;
  itemId?: string;
  partId?: string;
  sourceUrl: string;
  title?: string;
  trustedTitle?: boolean;
  scope: string;
}

export type ProbeResult =
  | {status:'available'; itemId:string; partId?:string}
  | {status:'expired' | 'unavailable'};

export type Lookup = (target:LinkTarget, signal:AbortSignal) => Promise<string | undefined>;

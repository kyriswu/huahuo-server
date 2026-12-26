export const queues = ['indexing', 'transcription', 'extraction', 'generation', 'maintenance'] as const;
export type QueueName = typeof queues[number];
// Internal wake-ups only. Never create a personal task or bill a user on this queue.
export const worldCollectionQueue = 'world-collect';
export const worldAudioQueue = 'world-transcribe';
// The logical task queue stays transcription. Only the delivery lane differs.
export const worldAsrQueue = 'world-asr';
export const worldSearchQueues = {
  bilibili: 'world-search-bilibili', douyin: 'world-search-douyin', xiaohongshu: 'world-search-xiaohongshu',
} as const;
export const worldQueues = [worldCollectionQueue, worldAudioQueue, ...Object.values(worldSearchQueues)] as const;
export type WorldQueue = typeof worldQueues[number];
export const isWorldQueue = (name:string):name is WorldQueue => worldQueues.some(q=>q===name);

export const defaultTaskConcurrency = { indexing: 4, transcription: 1, extraction: 1, generation: 1, maintenance: 1 } satisfies Record<QueueName, number>;

export const DEFAULT_SCHEDULER_INTERVAL_MS = 1000;
export const MIN_SCHEDULER_INTERVAL_MS = 100;
export const MAX_SCHEDULER_INTERVAL_MS = 10000;
export const DISPATCH_BATCH_SIZE = 20;
export const MAX_EXTRA_DELIVERIES = 3 * DISPATCH_BATCH_SIZE;
export const EXTRA_DISPATCH_BUDGET_MS = 1000;

export const DEFAULT_ASSET_GRAPH_CONCURRENCY = 2;
export const MAX_ASSET_GRAPH_CONCURRENCY = 500;
export const DEFAULT_VOICEPRINT_DISPATCH_CONCURRENCY = 6;
export const MAX_VOICEPRINT_DISPATCH_CONCURRENCY = 32;

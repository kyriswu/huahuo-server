export const queues = ['indexing', 'transcription', 'extraction', 'generation', 'maintenance'] as const;
export type QueueName = typeof queues[number];
// Internal wake-ups only. Never create a personal task or bill a user on this queue.
export const worldCollectionQueue = 'world-collect';
export const worldAudioQueue = 'world-transcribe';
export const worldSearchQueues = {
  bilibili: 'world-search-bilibili', douyin: 'world-search-douyin', xiaohongshu: 'world-search-xiaohongshu',
} as const;
export const worldQueues = [worldCollectionQueue, worldAudioQueue, ...Object.values(worldSearchQueues)] as const;
export type WorldQueue = typeof worldQueues[number];
export const isWorldQueue = (name:string):name is WorldQueue => worldQueues.some(q=>q===name);

export const defaultTaskConcurrency = { indexing: 4, transcription: 1, extraction: 1, generation: 1, maintenance: 1 } satisfies Record<QueueName, number>;

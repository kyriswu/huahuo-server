import type { QueueName } from './model.js';

export const defaultTaskConcurrency = { content: 2, ai: 1, commercial: 1, maintenance: 1 } satisfies Record<QueueName, number>;

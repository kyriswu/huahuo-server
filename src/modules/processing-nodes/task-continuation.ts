import type { TaskRow } from '../tasks/model.js';

export const nodeStartContinuationSql = "t.kind='processing.node-start' AND t.external_reference LIKE 'node-start:%'";
export const resumesNodeStart = (task: TaskRow) => task.kind === 'processing.node-start' && task.attempt_no > 0;

export const hasNodeStartup = (reference: string | null | undefined) => reference?.startsWith('node-start:') ?? false;

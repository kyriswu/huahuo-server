import { DomainError } from '../../lib/domain-error.js';
import { voiceprintBusyDelay } from '../../integrations/voiceprint/client.js';
import type { TaskRow } from '../tasks/model.js';

/** Durable dependency retries release their lease. A long outage falls back to sparse probes. */
export function voiceprintRetry(error: unknown, task: TaskRow) {
  const busy = voiceprintBusyDelay(error);
  if (busy !== undefined) return { code: 'VOICEPRINT_SERVICE_BUSY', delay: busy };
  if (!(error instanceof Error)) return;
  let code: string;
  if (error instanceof DomainError) {
    if (error.statusCode < 500 && error.code !== 'VOICEPRINT_MODEL_MISMATCH' && error.statusCode !== 408) return;
    code = error.code;
  } else {
    const reason = 'code' in error ? String(error.code) : '';
    if (!/^(08[A-Z0-9]{3}|57P0[123]|40001|40P01|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOSPC|EAI_AGAIN)$/.test(reason)
      && error.name !== 'TimeoutError' && error.name !== 'AbortError') return;
    code = 'VOICEPRINT_DEPENDENCY_UNAVAILABLE';
  }
  const since = task.voiceprint_failure_since;
  const cap = since && Date.now() - since.getTime() >= 86_400_000 ? 900_000 : 120_000;
  const base = Math.min(cap, 750 * 2 ** Math.min(task.voiceprint_failures ?? 0, 12));
  return { code,
    delay: Math.round(base * (0.75 + Math.random() * 0.25)) };
}

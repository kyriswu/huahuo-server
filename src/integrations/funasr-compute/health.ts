import { ServiceHttpClient, readJsonResponse } from '../http-client.js';
import type { FunAsrDevice } from './types.js';

const http = new ServiceHttpClient({ dependency: 'processing_node', operation: 'health' });

async function readReadyResponse(baseUrl: string, device: FunAsrDevice, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  try {
    signal?.throwIfAborted();
    const url = new URL('/readyz', baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return await http.request(url, { method: 'GET', signal }, { timeoutMs: 3000 }, async response => {
      if (device === 'cpu' ? response.status !== 200 : !response.ok) return null;
      const body = await readJsonResponse(response, 4096);
      if (body === null || typeof body !== 'object') return null;
      const readiness = body as Record<string, unknown>;
      return readiness.status === 'ready' && readiness.device === device ? readiness : null;
    });
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

export async function readFunAsrCpuCapacity(baseUrl: string, signal?: AbortSignal, requireNano = false): Promise<number | null> {
  const body = await readReadyResponse(baseUrl, 'cpu', signal);
  return requireNano && body?.asr_model !== 'Fun-ASR-Nano-2512' ? null : readyCapacity(body);
}

function readyCapacity(body: Record<string, unknown> | null) {
  const capacity = body?.max_concurrency;
  // The shared quota is stored in a PostgreSQL integer column.
  return typeof capacity === 'number' && Number.isInteger(capacity) && capacity > 0 && capacity <= 2_147_483_647
    ? capacity : null;
}

export async function fixedGpuCapacity(baseUrl:string, signal?:AbortSignal) {
  const body = await readReadyResponse(baseUrl,'cuda:0',signal);
  return body && {slots:readyCapacity(body) ?? undefined};
}

export async function checkFunAsrReady(baseUrl: string, signal?: AbortSignal, device: FunAsrDevice = 'cuda:0'): Promise<boolean> {
  return device === 'cpu'
    ? (await readFunAsrCpuCapacity(baseUrl, signal)) !== null
    : (await readReadyResponse(baseUrl, device, signal)) !== null;
}

/** ACS must never accept a previous-model image or a CPU process in a GPU slot. */
export async function checkNanoReady(baseUrl: string, signal: AbortSignal | undefined, device: FunAsrDevice): Promise<boolean> {
  return (await readNanoCapacity(baseUrl, signal, device)) !== null;
}

export async function readNanoCapacity(baseUrl: string, signal: AbortSignal | undefined, device: FunAsrDevice): Promise<number | null> {
  const body = await readReadyResponse(baseUrl, device, signal);
  return body?.asr_model === 'Fun-ASR-Nano-2512' ? readyCapacity(body) : null;
}

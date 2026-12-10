import { DomainError } from '../../lib/domain-error.js';
import { dimension } from './schema.js';
import { validModel, validVector, type Template } from './store.js';

export interface MatchPolicy { threshold: number; margin: number }
export interface Decision { status: 'matched' | 'unknown'; personId: string | null; score: number | null }
export const unknownSpeaker: Decision = Object.freeze({ status: 'unknown', personId: null, score: null });
// Leave room in the provider's 8 MiB multipart limit for templates and framing.
export const maxClipBytes = 7 * 1024 * 1024;

async function responseObject(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('VOICEPRINT_RESPONSE_EMPTY');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 16_384) throw new Error('VOICEPRINT_RESPONSE_TOO_LARGE');
      chunks.push(part.value);
    }
    const data: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('VOICEPRINT_RESPONSE_INVALID');
    return data as Record<string, unknown>;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export class VoiceprintClient {
  constructor(private readonly url: string, private readonly token: string, private readonly request = fetch) {}

  private async call(path: string, body?: FormData, abort?: AbortSignal): Promise<Record<string, unknown>> {
    let response: Response;
    const timeout = AbortSignal.timeout(25_000);
    try {
      response = await this.request(new URL(path, this.url), { method: body ? 'POST' : 'GET', body,
        headers: { authorization: `Bearer ${this.token}` }, redirect: 'error', signal: abort ? AbortSignal.any([abort, timeout]) : timeout });
    } catch { throw new DomainError(503, 'VOICEPRINT_SERVICE_UNAVAILABLE'); }
    if (response.ok) {
      try { return await responseObject(response); }
      catch { throw new DomainError(502, 'VOICEPRINT_RESPONSE_INVALID'); }
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 422) throw new DomainError(422, 'VOICEPRINT_AUDIO_REJECTED');
    if (response.status === 413) throw new DomainError(413, 'VOICEPRINT_AUDIO_TOO_LARGE');
    if (response.status === 409) throw new DomainError(409, 'VOICEPRINT_MODEL_MISMATCH');
    if (response.status === 429) throw new DomainError(429, 'VOICEPRINT_SERVICE_BUSY');
    throw new DomainError(503, 'VOICEPRINT_SERVICE_UNAVAILABLE');
  }

  async model(signal?: AbortSignal) {
    const data = await this.call('/readyz', undefined, signal);
    if (data?.status !== 'ready' || data.dimension !== dimension || !validModel(data.modelId)) {
      throw new DomainError(503, 'VOICEPRINT_MODEL_UNAVAILABLE');
    }
    return data.modelId;
  }

  private form(audio: Blob) {
    if (!audio.size || audio.size > maxClipBytes) throw new DomainError(413, 'VOICEPRINT_AUDIO_SIZE_INVALID');
    const form = new FormData();
    form.set('audio', audio, 'clip');
    return form;
  }

  async embed(audio: Blob) {
    const data = await this.call('/v1/embeddings', this.form(audio));
    if (data?.dimension !== dimension || !validModel(data.modelId) || !validVector(data.vector)) {
      throw new DomainError(502, 'VOICEPRINT_EMBEDDING_INVALID');
    }
    return { modelId: data.modelId, vector: data.vector };
  }

  async recognize(audio: Blob, modelId: string, candidates: Template[], policy: MatchPolicy, signal?: AbortSignal): Promise<Decision> {
    const form = this.form(audio);
    form.set('options', JSON.stringify({ candidates, threshold: policy.threshold, margin: policy.margin }));
    const data = await this.call('/v1/recognitions', form, signal);
    if (data?.modelId !== modelId) throw new DomainError(409, 'VOICEPRINT_MODEL_MISMATCH');
    const score = data.score;
    if (typeof score !== 'number' || !Number.isFinite(score) || score < -1 || score > 1) {
      throw new DomainError(502, 'VOICEPRINT_DECISION_INVALID');
    }
    if (data.status === 'unknown' && data.personId === null) return { ...unknownSpeaker, score };
    if (data.status !== 'matched' || score < policy.threshold || typeof data.personId !== 'string'
      || !candidates.some(item => item.personId === data.personId)) throw new DomainError(502, 'VOICEPRINT_DECISION_INVALID');
    return { status: 'matched', personId: data.personId, score };
  }
}

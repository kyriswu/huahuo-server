import { DomainError } from '../../lib/domain-error.js';
import { ServiceHttpClient, readJsonResponse } from '../http-client.js';
import { dimension } from './schema.js';
import { validModel, validVector, type Template } from './store.js';

export interface MatchPolicy { threshold: number; margin: number }
export interface Decision { status: 'matched' | 'unknown'; personId: string | null; score: number | null }
export const unknownSpeaker: Decision = Object.freeze({ status: 'unknown', personId: null, score: null });
// Leave room in the provider's 8 MiB multipart limit for templates and framing.
export const maxClipBytes = 7 * 1024 * 1024;

export class VoiceprintBusy extends DomainError {
  constructor(readonly retryAfterMs = 1000) { super(429, 'VOICEPRINT_SERVICE_BUSY'); }
}

export function voiceprintBusyDelay(error: unknown) {
  if (!(error instanceof DomainError) || error.code !== 'VOICEPRINT_SERVICE_BUSY') return undefined;
  // Stagger requests when several Worker slots hit the same busy inference process.
  const requested = error instanceof VoiceprintBusy ? error.retryAfterMs : 1000;
  return Math.max(250, requested) + Math.floor(Math.random() * 250);
}

function retryAfter(header: string | null) {
  if (!header) return;
  const delay = /^\d+$/u.test(header) ? Number(header) * 1000 : Math.max(0, Date.parse(header) - Date.now());
  if (Number.isSafeInteger(delay)) return Math.min(300_000, delay);
}

async function enrollmentRejection(response: Response) {
  const data = await readJsonResponse(response, 4096).catch(() => undefined);
  const code = data && typeof data === 'object' && 'code' in data ? data.code : undefined;
  switch (code) {
    case 'invalid_duration':
    case 'audio_too_long': return 'VOICEPRINT_DURATION_INVALID';
    case 'insufficient_audio': return 'VOICEPRINT_SPEECH_SHORT';
    case 'clipped_audio': return 'VOICEPRINT_CLIPPED';
    case 'inconsistent_speaker': return 'VOICEPRINT_INCONSISTENT';
    default: return 'VOICEPRINT_AUDIO_INVALID';
  }
}

export class VoiceprintClient {
  private readonly http: ServiceHttpClient;
  constructor(private readonly url: string, private readonly token: string, fetchImpl?: typeof fetch) {
    this.http = new ServiceHttpClient({ dependency: 'voiceprint', fetchImpl });
  }

  private async call(path: string, operation: string, body?: FormData, signal?: AbortSignal, appSample = false): Promise<Record<string, unknown>> {
    try {
      return await this.http.request(new URL(path, this.url), {
        method: body ? 'POST' : 'GET', body,
        headers: { authorization: `Bearer ${this.token}`, ...(appSample && { 'X-Voiceprint-App-Sample': 'true' }) }, signal,
      }, { timeoutMs: 25_000, operation }, async response => {
        if (response.status === 422) {
          const code = appSample ? await enrollmentRejection(response) : 'VOICEPRINT_AUDIO_REJECTED';
          throw new DomainError(422, code);
        }
        if (response.status === 413) throw new DomainError(413, 'VOICEPRINT_AUDIO_TOO_LARGE');
        if (response.status === 409) throw new DomainError(409, 'VOICEPRINT_MODEL_MISMATCH');
        if (response.status === 429) throw new VoiceprintBusy(retryAfter(response.headers.get('retry-after')));
        if (!response.ok) throw new DomainError(503, 'VOICEPRINT_SERVICE_UNAVAILABLE');
        const data = await readJsonResponse(response, 16_384)
          .catch(() => { throw new DomainError(502, 'VOICEPRINT_RESPONSE_INVALID'); });
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new DomainError(502, 'VOICEPRINT_RESPONSE_INVALID');
        return data as Record<string, unknown>;
      });
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(503, 'VOICEPRINT_SERVICE_UNAVAILABLE');
    }
  }

  async model(signal?: AbortSignal) {
    const data = await this.call('/readyz', 'health', undefined, signal);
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

  async embed(audio: Blob, appSample = false, signal?: AbortSignal) {
    const data = await this.call('/v1/embeddings', 'embed', this.form(audio), signal, appSample);
    if (data?.dimension !== dimension || !validModel(data.modelId) || !validVector(data.vector)) {
      throw new DomainError(502, 'VOICEPRINT_EMBEDDING_INVALID');
    }
    if (appSample) {
      const { durationMs, speechMs } = data;
      if (typeof durationMs !== 'number' || !Number.isInteger(durationMs) || durationMs < 0 || typeof speechMs !== 'number'
        || !Number.isInteger(speechMs) || speechMs < 0 || speechMs > durationMs) throw new DomainError(502, 'VOICEPRINT_EMBEDDING_INVALID');
      if (durationMs < 10_000 || durationMs > 15_000) throw new DomainError(422, 'VOICEPRINT_DURATION_INVALID');
      if (speechMs < 5000) throw new DomainError(422, 'VOICEPRINT_SPEECH_SHORT');
    }
    return { modelId: data.modelId, vector: data.vector };
  }

  async recognize(audio: Blob, modelId: string, candidates: Template[], policy: MatchPolicy, signal?: AbortSignal): Promise<Decision> {
    const form = this.form(audio);
    form.set('options', JSON.stringify({ candidates, threshold: policy.threshold, margin: policy.margin }));
    const data = await this.call('/v1/recognitions', 'recognize', form, signal);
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

import { Agent } from 'node:https';
import { publicProxyForUrl } from '../egress.js';
import { asr } from 'tencentcloud-sdk-nodejs-asr';
import type { TianlaiConfig } from '../../config/tianlai.js';
import { parseTranscript, type FunAsrEvent } from './client.js';

export const tianlaiUrl = 'https://asr.tencentcloudapi.com';
export const tianlaiMaxBytes = 1_000_000_000;
export const tianlaiTimeoutMs = 60_000;

export function tianlaiInputError(bytes: number, fileName: string, seconds: number | null) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > tianlaiMaxBytes) return 'TIANLAI_UNSUPPORTED_SIZE';
  if (seconds !== null && seconds > 5 * 3600) return 'TIANLAI_UNSUPPORTED_DURATION';
  if (!/\.(wav|mp3|m4a|aac|amr|ogg|opus|flac)$/iu.test(fileName)) return 'TIANLAI_UNSUPPORTED_FORMAT';
  return null;
}

export class TianlaiError extends Error {
  constructor(readonly code: string) { super(code); }
}
const model = '16k_zh_en_meeting';
type Client = InstanceType<typeof asr.v20190614.Client>;
type Result = NonNullable<Awaited<ReturnType<Client['DescribeTaskStatus']>>['Data']>;

// The SDK can include the signed request in its message. Only accept structured codes.
export function tianlaiErrorCode(error: unknown, fallback: string) {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.length <= 100 && /^[A-Za-z][A-Za-z0-9_.]*$/u.test(code)
    ? code : fallback;
}

export function tianlaiResult(data: Result, remoteId: string, submissionId: string, elapsedSeconds: number): FunAsrEvent {
  const segments = (data.ResultDetail ?? []).map(sentence => ({
    text: sentence.FinalSentence, start_ms: sentence.StartMs, end_ms: sentence.EndMs,
    speaker_id: sentence.SpeakerId == null ? null : String(sentence.SpeakerId),
  }));
  if ((!segments.length && data.Result?.trim() !== '') || segments.some(s => s.speaker_id === null || !s.text?.trim())) {
    throw new TianlaiError('TIANLAI_INCOMPLETE_RESULT');
  }
  // Result can include line prefixes with the speaker and timestamps. Use the actual sentences for the asset.
  const text = segments.map(s => s.text).join('\n');
  return { taskId: remoteId, eventId: 'evt_' + submissionId.replaceAll('-', ''), status: 'succeeded', error: null,
    result: parseTranscript({ text, duration_seconds: data.AudioDuration, processing_seconds: elapsedSeconds, segments }) };
}

export class TianlaiClient {
  private readonly client: Client;
  constructor(private readonly config: TianlaiConfig) {
    const proxy = publicProxyForUrl(tianlaiUrl);
    this.client = new asr.v20190614.Client({
      credential: { secretId: config.secretId, secretKey: config.secretKey },
      profile: { httpProfile: { reqTimeout: 12, proxy: proxy || undefined,
        agent: proxy ? undefined : new Agent({ keepAlive: false }) } },
    });
  }

  async submit(url: string, submissionId: string) {
    const response = await this.client.CreateRecTask({
      EngineModelType: model, ChannelNum: 1, ResTextFormat: 1, SourceType: 0, Url: url,
      SpeakerDiarization: 1, SpeakerNumber: 0,
      ...(this.config.hotwords && { HotwordList: this.config.hotwords }),
    });
    const id = response.Data?.TaskId;
    if (!id || !Number.isSafeInteger(id) || id < 0) throw new TianlaiError('TIANLAI_INVALID_TASK_ID');
    // Tencent task IDs can repeat on different days. Keep the local submission unique.
    return 'tianlai_' + id + '_' + submissionId.replaceAll('-', '');
  }

  async poll(remoteId: string, submissionId: string, elapsedSeconds: number): Promise<'pending' | 'failed' | FunAsrEvent> {
    const id = /^tianlai_(\d+)_[0-9a-f]{32}$/u.exec(remoteId)?.[1];
    if (!id || !Number.isSafeInteger(Number(id))) throw new TianlaiError('TIANLAI_INVALID_TASK_ID');
    const { Data } = await this.client.DescribeTaskStatus({ TaskId: Number(id) });
    if (Data?.Status === 0 || Data?.Status === 1) return 'pending';
    if (Data?.Status === 3) return 'failed';
    if (Data?.Status !== 2) throw new TianlaiError('TIANLAI_INVALID_STATUS');
    return tianlaiResult(Data, remoteId, submissionId, elapsedSeconds);
  }
}

import { Agent } from 'node:https';
import { getProxyForUrl } from 'proxy-from-env';
import { sts } from 'tencentcloud-sdk-nodejs-sts';
import type { SpeechConfig } from '../config/speech.js';
import { DomainError } from '../lib/domain-error.js';

export const speechDurationSeconds = 1800;
export const speechRefreshSeconds = 300;
export const speechStsTimeoutSeconds = 5;
export const realtimeSpeechPolicy = {
  version: '2.0',
  statement: [{ effect: 'allow', action: ['name/asr:RealtimeRecognition'], resource: '*' }],
};

export interface SpeechCredentials {
  appId: string;
  tmpSecretId: string;
  tmpSecretKey: string;
  token: string;
  expiresAt: number;
}
export interface IssuedSpeechCredentials {
  credentials: SpeechCredentials;
  requestId?: string;
}
export interface SpeechCredentialIssuer { issue(): Promise<IssuedSpeechCredentials>; }

export function usableSpeechCredentials(value: unknown, appId: string, now: number): value is SpeechCredentials {
  if (!value || typeof value !== 'object') return false;
  const c = value as Partial<SpeechCredentials>;
  return c.appId === appId
    && [c.tmpSecretId, c.tmpSecretKey, c.token].every(v => typeof v === 'string' && v.length > 0 && v.length <= 16384 && !/\s/u.test(v))
    && Number.isSafeInteger(c.expiresAt) && c.expiresAt! > now + speechRefreshSeconds
    && c.expiresAt! <= now + speechDurationSeconds + 60;
}

export class TencentSpeechSts implements SpeechCredentialIssuer {
  private readonly client;
  constructor(private readonly config: SpeechConfig) {
    const proxy = config.proxyUrl ?? getProxyForUrl('https://sts.tencentcloudapi.com');
    this.client = new sts.v20180813.Client({
      credential: { secretId: config.secretId, secretKey: config.secretKey },
      region: 'ap-beijing',
      profile: { httpProfile: { endpoint: 'sts.tencentcloudapi.com', reqTimeout: speechStsTimeoutSeconds,
        proxy: proxy || undefined,
        // Prevent the SDK's http_proxy fallback from bypassing NO_PROXY.
        agent: proxy ? undefined : new Agent({ keepAlive: false }) } },
    });
  }

  async issue(): Promise<IssuedSpeechCredentials> {
    try {
      const result = await this.client.GetFederationToken({
        Name: 'HuahuoRealtimeSpeech',
        Policy: encodeURIComponent(JSON.stringify(realtimeSpeechPolicy)),
        DurationSeconds: speechDurationSeconds,
      });
      const credentials = {
        appId: this.config.appId,
        tmpSecretId: result.Credentials?.TmpSecretId,
        tmpSecretKey: result.Credentials?.TmpSecretKey,
        token: result.Credentials?.Token,
        expiresAt: result.ExpiredTime,
      };
      if (!usableSpeechCredentials(credentials, this.config.appId, Math.floor(Date.now() / 1000))) throw new Error('INVALID_STS_RESPONSE');
      return { credentials, requestId: /^[a-f0-9-]{36}$/iu.test(result.RequestId ?? '') ? result.RequestId : undefined };
    } catch {
      // SDK errors can contain requests, credentials or provider response bodies.
      // Never retain them as a cause or send them to application logging.
      throw new DomainError(503, 'SPEECH_PROVIDER_UNAVAILABLE');
    }
  }
}

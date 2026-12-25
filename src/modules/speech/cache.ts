import { Redis } from 'ioredis';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AppConfig } from '../../config/config.js';
import type { SpeechConfig } from '../../config/speech.js';
import { DomainError } from '../../lib/domain-error.js';
import { speechStsTimeoutSeconds, usableSpeechCredentials, type SpeechCredentialIssuer, type SpeechCredentials } from '../../integrations/tencent-sts.js';
import type { Scope } from '../identity/store.js';

// Fixed windows start on the first accepted request; rejection never extends TTL.
const limitScript = `
for i,key in ipairs(KEYS) do
  if tonumber(redis.call('GET',key) or '0') >= tonumber(ARGV[i]) then return 0 end
end
for _,key in ipairs(KEYS) do
  if redis.call('INCR',key) == 1 then redis.call('EXPIRE',key,60) end
end
return 1`;
const publishScript = `
if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET',KEYS[2],ARGV[2],'PX',ARGV[3])
redis.call('DEL',KEYS[1])
return 1`;
const unlockScript = `
if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end
return 0`;

type Audit = (fields: { event: string; userId: string; sessionId: string; expiresAt?: number; requestId?: string }) => void;

/** A separate bounded Redis client; a cache/limiter failure must not issue STS. */
export class SpeechCredentialCache {
  private readonly prefix: string;
  constructor(private readonly redis: Redis, private readonly config: SpeechConfig, environmentPrefix: string,
    private readonly issuer: SpeechCredentialIssuer, private readonly audit: Audit) {
    const account = createHash('sha256').update(JSON.stringify([config.appId, config.secretId, config.secretKey])).digest('hex');
    this.prefix = `${environmentPrefix}:speech:realtime:v1:${account}`;
  }

  private async limit(keys: string[], limits: number[]) {
    if (await this.redis.eval(limitScript, keys.length, ...keys, ...limits) !== 1) throw new DomainError(429, 'SPEECH_RATE_LIMITED');
  }

  async get(scope: Scope): Promise<SpeechCredentials> {
    try {
      const key = `${this.prefix}:${scope.userId}:${scope.sessionId}`;
      await this.limit([`${key}:requests`, `${this.prefix}:user:${scope.userId}:requests`, `${this.prefix}:requests`], [10, 20, 600]);
      const lockKey = `${key}:lock`, token = randomUUID();
      const deadline = performance.now() + (speechStsTimeoutSeconds + 2) * 1000;
      do {
        const cached = await this.read(key);
        if (cached) return cached;
        if (await this.redis.set(lockKey, token, 'PX', 10_000, 'NX') === 'OK') {
          try {
            // Another instance can publish between the first read and lock claim.
            const existing = await this.read(key);
            if (existing) return existing;
            await this.limit([`${this.prefix}:issues`], [60]);
            const issued = await this.issuer.issue();
            const now = Math.floor(Date.now() / 1000);
            if (!usableSpeechCredentials(issued.credentials, this.config.appId, now)) throw new DomainError(503, 'SPEECH_PROVIDER_UNAVAILABLE');
            const ttl = issued.credentials.expiresAt * 1000 - Date.now();
            if (await this.redis.eval(publishScript, 2, lockKey, key, token, JSON.stringify(issued.credentials), ttl) !== 1) {
              throw new DomainError(503, 'SPEECH_CREDENTIALS_UNAVAILABLE');
            }
            this.audit({ event: 'speech.credentials.issued', userId: scope.userId, sessionId: scope.sessionId,
              expiresAt: issued.credentials.expiresAt, requestId: issued.requestId });
            return issued.credentials;
          } finally {
            await this.redis.eval(unlockScript, 1, lockKey, token);
          }
        }
        await delay(50);
      } while (performance.now() < deadline);
      throw new DomainError(503, 'SPEECH_CREDENTIALS_UNAVAILABLE');
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(503, 'SPEECH_CREDENTIALS_UNAVAILABLE');
    }
  }

  private async read(key: string): Promise<SpeechCredentials | undefined> {
    const raw = await this.redis.get(key);
    if (!raw || raw.length > 65536) return;
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return; }
    if (usableSpeechCredentials(value, this.config.appId, Math.floor(Date.now() / 1000))) return value;
  }
}

export function speechRedis(config: AppConfig) {
  const redis = new Redis(config.redisCacheUrl, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false, connectTimeout: 1500, commandTimeout: 2000,
    retryStrategy: times => Math.min(times * 200, 2000) });
  redis.on('error', () => undefined);
  return redis;
}

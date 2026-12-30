import { DomainError } from '../../lib/domain-error.js';
import { admitLua, evalAuth, maxFailures, recordResultLua, type LimitCache } from './auth-limits.js';

const validitySeconds = 300;
const receiptSeconds = 86400;
type Mode = 'live' | 'mock';
interface OtpRequest { phoneHash: string; id: string; mode: Mode; keyHash?: string; }

// A receipt can outlive its code to reject late retries. Only the active key
// contains a code MAC. Both the deadline and remaining cooldown use Redis time.
const readRequest = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local receipt, active, cooldown = KEYS[1], KEYS[2], KEYS[3]
local remaining = math.max(0, math.ceil(redis.call('PTTL', cooldown) / 1000))
local latest = tonumber(redis.call('HGET', active, 'expires') or '0')
local id, mode, state, expires = unpack(redis.call('HMGET', receipt, 'id', 'mode', 'state', 'expires'))
`;

const reserve = `${admitLua}
${readRequest}
if id then
  if tonumber(expires) <= now or (state ~= 'failed' and tonumber(expires) < latest) then
    return 'IDEMPOTENCY_KEY_EXPIRED'
  end
  if state ~= 'sent' or mode ~= ARGV[2] then return 'SMS_DELIVERY_NOT_CONFIRMED' end
  if redis.call('HGET', active, 'id') ~= id then return 'IDEMPOTENCY_KEY_EXPIRED' end
  return {id, remaining}
end
if remaining > 0 then return remaining end
local retry = admit({KEYS[4], KEYS[5], KEYS[6]}, {${maxFailures}, 0, 20, 3600, 10, 86400})
if retry > 0 then return retry end
redis.call('HSET', receipt, 'id', ARGV[1], 'mode', ARGV[2], 'state', 'pending', 'expires', now + ${validitySeconds * 1000})
redis.call('EXPIRE', receipt, ARGV[3])
redis.call('SET', cooldown, ARGV[1], 'EX', 60)
return 0`;

// A failed resend leaves the previous code intact. A delayed response must
// never supersede a newer confirmed request, even after its code was consumed.
const finish = `${readRequest}
if id ~= ARGV[1] or state ~= 'pending' then return 'SMS_CODE_EXPIRED' end
if ARGV[2] == 'failed' then
  redis.call('HSET', receipt, 'state', 'failed')
  return 0
end
if tonumber(expires) <= now or tonumber(expires) < latest then return 'SMS_CODE_EXPIRED' end
redis.call('HSET', active, 'id', id, 'mode', mode, 'hash', ARGV[3], 'expires', expires)
redis.call('PEXPIREAT', active, expires)
redis.call('HSET', receipt, 'state', 'sent')
return remaining`;

const consume = `${recordResultLua}
local id, mode, hash = unpack(redis.call('HMGET', KEYS[1], 'id', 'mode', 'hash'))
if not hash or id ~= ARGV[1] or mode ~= ARGV[2] then return 'SMS_CODE_EXPIRED' end
local valid = hash == ARGV[3]
local retry = recordResult(KEYS[2], ${maxFailures}, 300, valid)
if retry > 0 then return retry end
if not valid then return 'SMS_CODE_INVALID' end
redis.call('HDEL', KEYS[1], 'hash')
return 'consumed'`;

const release = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

function seconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export class OtpStore {
  private readonly prefix: string;
  constructor(private readonly cache: LimitCache | undefined, namespace: string) {
    this.prefix = namespace + ':auth:';
  }

  private base(phoneHash: string) {
    return this.prefix + 'otp:' + phoneHash;
  }

  private keys({phoneHash, keyHash, id}: OtpRequest) {
    const base = this.base(phoneHash);
    return [base + ':receipt:' + (keyHash ?? id), base + ':active', base + ':cooldown'];
  }

  async reserve(request: OtpRequest, ipHash: string) {
    const limits = this.prefix + 'limits:';
    const result = await evalAuth(this.cache, reserve, [...this.keys(request),
      limits+'otp:'+request.phoneHash, limits+'sms-ip:'+ipHash, limits+'sms-day:'+request.phoneHash],
      request.id, request.mode, request.keyHash ? receiptSeconds : validitySeconds);
    if (result === 0) return null;
    if (Array.isArray(result) && typeof result[0] === 'string' && seconds(result[1])) {
      return {smsRequestId: result[0], cooldownSeconds: result[1], providerMode: request.mode};
    }
    if (result === 'IDEMPOTENCY_KEY_EXPIRED' || result === 'SMS_DELIVERY_NOT_CONFIRMED') throw new DomainError(409, result);
    if (seconds(result)) throw new DomainError(429, 'SMS_RATE_LIMITED', false, {retryAfterSeconds:result});
    throw new DomainError(503, 'DEPENDENCY_NOT_READY');
  }

  async finish(request: OtpRequest, codeHash: string | null) {
    const result = await evalAuth(this.cache, finish, this.keys(request), request.id, codeHash ? 'sent' : 'failed', codeHash ?? '');
    if (result === 'SMS_CODE_EXPIRED') throw new DomainError(409, result);
    if (!seconds(result)) throw new DomainError(503, 'DEPENDENCY_NOT_READY');
    return result;
  }

  async consume(request: OtpRequest, codeHash: string) {
    const result = await evalAuth(this.cache, consume, [
      this.base(request.phoneHash)+':active', this.prefix+'limits:otp:'+request.phoneHash,
    ], request.id, request.mode, codeHash);
    if (result === 'consumed') return;
    if (result === 'SMS_CODE_INVALID' || result === 'SMS_CODE_EXPIRED') throw new DomainError(401, result);
    if (seconds(result) && result > 0) throw new DomainError(429, 'SMS_CODE_ATTEMPTS_EXCEEDED', false, {retryAfterSeconds:result});
    throw new DomainError(503, 'DEPENDENCY_NOT_READY');
  }

  async releaseCooldown(phoneHash: string, id: string) {
    await evalAuth(this.cache, release, [this.base(phoneHash)+':cooldown'], id);
  }
}

import { DomainError } from '../../lib/domain-error.js';

export interface LimitCache {
  eval?(script: string, keyCount: number, ...args: (string | number)[]): Promise<unknown>;
}

// Check every budget before spending any. A denied request never extends a window.
// Each key has a (maximum, seconds) pair. A zero duration only checks a failure lock.
const admit = `
for i,key in ipairs(KEYS) do
  if tonumber(redis.call('GET',key) or '0') >= tonumber(ARGV[2*i-1]) then
    if ARGV[2*i] == '0' then return math.max(1,math.ceil(redis.call('PTTL',key)/1000)) end
    return 60
  end
end
for i,key in ipairs(KEYS) do
  local seconds = tonumber(ARGV[2*i])
  if seconds > 0 and redis.call('INCR',key) == 1 then redis.call('EXPIRE',key,seconds) end
end
return 0`;

// Serialize the decision with the result, including concurrent password checks.
// Only a new failure refreshes the timer. Even a valid credential cannot clear a lock.
const recordResult = `
local failures = tonumber(redis.call('GET',KEYS[1]) or '0')
if failures >= tonumber(ARGV[1]) then
  return math.max(1,math.ceil(redis.call('PTTL',KEYS[1])/1000))
end
if ARGV[3] == '1' then
  redis.call('DEL',KEYS[1])
else
  redis.call('SET',KEYS[1],failures+1,'EX',ARGV[2])
end
return 0`;

const maxFailures = 5;

export class AuthLimits {
  private readonly prefix: string;
  constructor(private readonly cache: LimitCache | undefined, namespace: string) {
    this.prefix = `${namespace}:auth:limits:`;
  }

  private async check(script: string, code: string, keys: string[], ...args: number[]) {
    let retry: unknown;
    try {
      retry = await this.cache?.eval?.(script, keys.length, ...keys.map(key => this.prefix + key), ...args);
    } catch {
      throw new DomainError(503, 'DEPENDENCY_NOT_READY');
    }
    if (typeof retry !== 'number' || !Number.isSafeInteger(retry) || retry < 0) {
      throw new DomainError(503, 'DEPENDENCY_NOT_READY');
    }
    if (retry > 0) throw new DomainError(429, code, false, {retryAfterSeconds: retry});
  }

  sms(ipHash: string, phoneHash: string) {
    return this.check(admit, 'SMS_RATE_LIMITED', ['otp:'+phoneHash, 'sms-ip:'+ipHash, 'sms-day:'+phoneHash],
      maxFailures, 0, 20, 3600, 10, 86400);
  }

  login(ipHash: string) {
    return this.check(admit, 'SMS_RATE_LIMITED', ['login:'+ipHash], 60, 600);
  }

  otpResult(phoneHash: string, valid: boolean) {
    return this.check(recordResult, 'SMS_CODE_ATTEMPTS_EXCEEDED', ['otp:'+phoneHash], maxFailures, 300, Number(valid));
  }

  admin(ipHash: string, userHash: string) {
    return this.check(admit, 'ADMIN_RATE_LIMITED', ['admin-ip:'+ipHash, 'admin-user:'+userHash], 30, 900, maxFailures, 0);
  }

  adminResult(userHash: string, valid: boolean) {
    return this.check(recordResult, 'ADMIN_RATE_LIMITED', ['admin-user:'+userHash], maxFailures, 900, Number(valid));
  }
}

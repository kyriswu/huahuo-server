import { DomainError } from '../../lib/domain-error.js';

export interface LimitCache {
  eval?(script: string, keyCount: number, ...args: (string | number)[]): Promise<unknown>;
}

// Check every budget before spending any. A denied request never extends a window.
// Each key has a (maximum, seconds) pair. A zero duration only checks a failure lock.
export const admitLua = `
local function admit(keys, args)
  for i,key in ipairs(keys) do
    if tonumber(redis.call('GET',key) or '0') >= tonumber(args[2*i-1]) then
      if tonumber(args[2*i]) == 0 then return math.max(1,math.ceil(redis.call('PTTL',key)/1000)) end
      return 60
    end
  end
  for i,key in ipairs(keys) do
    local seconds = tonumber(args[2*i])
    if seconds > 0 and redis.call('INCR',key) == 1 then redis.call('EXPIRE',key,seconds) end
  end
  return 0
end`;

// Serialize the decision with the result, including concurrent password checks.
// Only a new failure refreshes the timer. Even a valid credential cannot clear a lock.
export const recordResultLua = `
local function recordResult(key, maximum, seconds, valid)
  local failures = tonumber(redis.call('GET',key) or '0')
  if failures >= maximum then
    return math.max(1,math.ceil(redis.call('PTTL',key)/1000))
  end
  if valid then
    redis.call('DEL',key)
  else
    redis.call('SET',key,failures+1,'EX',seconds)
  end
  return 0
end`;

const admit = `${admitLua}
return admit(KEYS, ARGV)`;
const recordResult = `${recordResultLua}
return recordResult(KEYS[1], tonumber(ARGV[1]), ARGV[2], ARGV[3] == '1')`;

export const maxFailures = 5;

export async function evalAuth(cache: LimitCache | undefined, script: string, keys: string[], ...args: (string | number)[]) {
  try {
    const reply = await cache?.eval?.(script, keys.length, ...keys, ...args);
    if (reply != null) return reply;
  } catch { /* Do not expose Redis details. */ }
  throw new DomainError(503, 'DEPENDENCY_NOT_READY');
}

export class AuthLimits {
  private readonly prefix: string;
  constructor(private readonly cache: LimitCache | undefined, namespace: string) {
    this.prefix = `${namespace}:auth:limits:`;
  }

  private async check(script: string, code: string, keys: string[], ...args: number[]) {
    const retry = await evalAuth(this.cache, script, keys.map(key => this.prefix + key), ...args);
    if (typeof retry !== 'number' || !Number.isSafeInteger(retry) || retry < 0) {
      throw new DomainError(503, 'DEPENDENCY_NOT_READY');
    }
    if (retry > 0) throw new DomainError(429, code, false, {retryAfterSeconds: retry});
  }

  login(ipHash: string) {
    return this.check(admit, 'SMS_RATE_LIMITED', ['login:'+ipHash], 60, 600);
  }

  admin(ipHash: string, userHash: string) {
    return this.check(admit, 'ADMIN_RATE_LIMITED', ['admin-ip:'+ipHash, 'admin-user:'+userHash], 30, 900, maxFailures, 0);
  }

  adminResult(userHash: string, valid: boolean) {
    return this.check(recordResult, 'ADMIN_RATE_LIMITED', ['admin-user:'+userHash], maxFailures, 900, Number(valid));
  }
}

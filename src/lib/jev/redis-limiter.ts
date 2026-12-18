import type { Redis } from 'ioredis';
import { createHash } from 'node:crypto';
import type { JevConfig } from '../../config/jev.js';
import { JevError } from './contracts.js';

// All keys share the organization's cluster slot. No API keys, user data or prompts enter Redis.
// The rate window is independent of leases. Finishing a fast request never refunds its rate.
const script = `
local meta, window, active = unpack(KEYS)
local op, id, signature = ARGV[1], ARGV[2], ARGV[3]
local version, rate, tokens, capacity, lease = tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8])
local estimate, actual, status, retry = tonumber(ARGV[9]), tonumber(ARGV[10]), tonumber(ARGV[11]), tonumber(ARGV[12])
local clock = redis.call('TIME')
local now = tonumber(clock[1])*1000 + math.floor(tonumber(clock[2])/1000)
local function get(k) return tonumber(redis.call('HGET',meta,k) or '0') end
local function set(...) redis.call('HSET',meta,...) end
local function failed() return {-1,0,0,0,0} end
local count = redis.call('ZCARD',window)
local running = redis.call('ZCARD',active)
if count ~= get('count') or running ~= get('running') then return failed() end
if redis.call('EXISTS',meta) == 0 then
  if op ~= 'take' then return failed() end
  set('version',version,'signature',signature,'scale',1,'speed',1,'slots',capacity)
  -- A running client detected total state loss. Fence the longest permitted lease,
  -- then let a single probe resume traffic instead of refilling every budget.
  if ARGV[13] == 'seen' then
    set('cool',now+math.max(122000,tonumber(ARGV[16])),'slots',1,'speed',0.25)
    return failed()
  end
end
if op == 'take' then
  if version < get('version') then return failed() end
  if version > get('version') then
    -- Fence old replicas immediately. Existing leases and all cooldowns remain valid.
    -- A new policy is the explicit recovery point for a bad usage calibration.
    set('version',version,'signature',signature,'scale',1,'slots',math.min(capacity,get('slots')),
        'next',math.max(now+1000,get('next')))
  end
  if signature ~= redis.call('HGET',meta,'signature') then return failed() end
end
if get('scale') < 1 or get('speed') <= 0 or get('slots') <= 0 or (count > 0 and get('total') <= 0) then return failed() end
local total = get('total')
local expired = redis.call('ZRANGEBYSCORE',window,'-inf',now-1000)
for _,entry in ipairs(expired) do total = total - tonumber(string.match(entry,'^(%d+):')) end
if total < 0 then return failed() end
if #expired > 0 then
  redis.call('ZREMRANGEBYSCORE',window,'-inf',now-1000)
  count = count - #expired
  set('count',count,'total',total)
end
running = running - redis.call('ZREMRANGEBYSCORE',active,'-inf',now)
set('running',running)
local probe = redis.call('HGET',meta,'probe')
if probe and not redis.call('ZSCORE',active,probe) then
  redis.call('HDEL',meta,'probe')
  probe = false
end
local function result(wait, cost)
  return {wait,cost,count,total,running}
end
local function account(cost)
  redis.call('ZADD',window,now,cost..':'..id)
  count = count + 1
  total = total + cost
  set('total',total,'count',count)
end
if op == 'take' then
  local cost = math.ceil(estimate*get('scale'))
  -- ZADD updates an existing member in place. Never increment counters for a replay.
  if redis.call('ZSCORE',active,id) or redis.call('ZSCORE',window,cost..':'..id) then return failed() end
  if cost > tokens then return result(-2,0) end
  local speed = get('speed')
  local wait = math.max(get('cool')-now,get('next')-now,0)
  if count >= math.max(1,math.floor(rate*speed)) or total+cost > tokens then
    local oldest = redis.call('ZRANGE',window,0,0,'WITHSCORES')
    wait = math.max(wait,tonumber(oldest[2])+1000-now)
  end
  if running >= get('slots') or probe then wait = math.max(wait,25) end
  if KEYS[4] then
    redis.call('ZREMRANGEBYSCORE',KEYS[4],'-inf',now-1000)
    if redis.call('ZCARD',KEYS[4]) >= tonumber(ARGV[15]) then
      local oldest = redis.call('ZRANGE',KEYS[4],0,0,'WITHSCORES')
      wait = math.max(wait,tonumber(oldest[2])+1000-now)
    end
  end
  if wait > 0 then return result(wait,cost) end
  if KEYS[4] then
    redis.call('ZADD',KEYS[4],now,id)
    redis.call('PEXPIRE',KEYS[4],1000)
  end
  if get('cool') > 0 then set('probe',id) end
  account(cost)
  running = running + 1
  set('running',running,'next',now+math.ceil(1000*math.max(1/rate,cost/tokens)/speed))
  redis.call('ZADD',active,now+lease,id)
  return result(0,cost)
end
-- Only a live owner may settle a lease once. Unknown outcomes do not call this operation.
if redis.call('ZREM',active,id) == 0 then
  -- A stale rejection cannot establish a shared cooldown or authorize another send.
  if status == 429 or status == 529 then return failed() end
  return result(0,0)
end
running = running - 1
set('running',running)
if probe == id then redis.call('HDEL',meta,'probe') end
if status == 429 or status == 529 then
  local failures = math.min(8,get('failures')+1)
  local delay = math.max(retry,250*2^(failures-1))
  set('cool',math.max(get('cool'),now+delay),'failures',failures)
  if status == 429 then set('speed',math.max(0.0625,get('speed')/2))
  else set('slots',math.max(1,math.floor(get('slots')/2))) end
  return result(get('cool')-now,0)
end
if status == 200 then
  if probe == id and get('cool') <= now then set('cool',0,'failures',0) end
  if get('cool') == 0 and version == get('version') then
    set('speed',math.min(1,get('speed')+0.1),'slots',math.min(capacity,get('slots')+1))
  end
  if actual > estimate then
    local extra = actual-estimate
    -- A distinct member expires one second after discovery, even for a late response.
    id = id..':debt'
    account(extra)
    set('next',math.max(get('next'),now+1000))
    if version == get('version') then set('scale',math.max(get('scale'),actual/tonumber(ARGV[14]))) end
  end
end
return result(0,0)
`;

const scriptId = createHash('sha1').update(script).digest('hex');
export type Coordination = Pick<Redis, 'eval'> & Partial<Pick<Redis, 'evalsha'>>;
export class RedisLimiter {
  private readonly keys: string[];
  private readonly policy: (string | number)[];
  private seen = false;
  private cached = false;
  private cooldownUntil = 0;
  private readonly principalRps: number;
  private readonly tokens: number;
  private readonly capacity: number;
  constructor(private readonly redis: Coordination, config: JevConfig) {
    this.keys = ['meta', 'window', 'active'].map(name => 'jev:{' + config.scope + '}:' + name);
    const rate = config.rps * (1 - config.headroom);
    const tokens = Math.floor(config.tps * (1 - config.headroom));
    this.tokens = tokens;
    this.capacity = config.concurrency;
    this.principalRps = config.principalRps ?? 0;
    this.policy = [JSON.stringify([rate, tokens, config.concurrency, this.principalRps]), config.revision,
      rate, tokens, config.concurrency, config.timeoutMs + 2000];
  }

  async take(id: string, estimate: number, principal = 'local') {
    const result = await this.run('take', id, estimate, 0, 0, 0, estimate, principal);
    if (result.waitMs > 0) return { ...result, kind: 'wait' as const };
    const { cost, requests, tokens, active } = result;
    if (cost < estimate || requests < 1 || tokens < cost || tokens > this.tokens || active < 1 || active > this.capacity)
      throw new JevError('JEV_LIMITER_UNAVAILABLE');
    return { ...result, kind: 'granted' as const, id };
  }

  finish(id: string, reserved: number, outcome?:
    | { status: 200; actual: number; base: number }
    | { status: 429 | 529; retryAfterMs?: number }) {
    if (outcome?.status === 200) return this.run('finish', id, reserved, outcome.actual, 200, 0, outcome.base);
    return this.run('finish', id, reserved, 0, outcome?.status ?? 0, outcome?.retryAfterMs ?? 0, reserved);
  }

  private async run(op: 'take' | 'finish', id: string, estimate: number, actual: number, status: number, retry: number, base: number, principal?: string) {
    const keys = this.principalRps && principal !== undefined
      ? [...this.keys, this.keys[0] + ':' + createHash('sha256').update(principal).digest('hex')] : this.keys;
    const args = [...keys, op, id, ...this.policy, estimate, actual, status, retry,
      this.seen ? 'seen' : 'new', base, this.principalRps, Math.max(0, Math.ceil(this.cooldownUntil - performance.now()))];
    let raw: unknown;
    try {
      // Never replay an ambiguous write. NOSCRIPT alone proves that Redis did not execute it.
      if (this.cached && this.redis.evalsha) {
        try { raw = await this.redis.evalsha(scriptId, keys.length, ...args); }
        catch (error) {
          if (!(error instanceof Error && error.message.startsWith('NOSCRIPT '))) throw error;
          raw = await this.redis.eval(script, keys.length, ...args);
        }
      } else {
        raw = await this.redis.eval(script, keys.length, ...args);
        this.cached = true;
      }
    } catch {
      throw new JevError('JEV_LIMITER_UNAVAILABLE');
    }
    if (!Array.isArray(raw) || raw.length !== 5 || !raw.every(Number.isSafeInteger) || raw[0] < -2 || raw[0] === -1)
      throw new JevError('JEV_LIMITER_UNAVAILABLE');
    this.seen = true;
    if (raw[0] === -2) throw new JevError('JEV_REQUEST_OVER_BUDGET');
    const [waitMs, cost, requests, tokens, active] = raw as [number, number, number, number, number];
    if (Math.min(cost, requests, tokens, active) < 0
      || ((status === 429 || status === 529) && waitMs < Math.max(250, retry)))
      throw new JevError('JEV_LIMITER_UNAVAILABLE');
    if (waitMs > 0) this.cooldownUntil = Math.max(this.cooldownUntil, performance.now() + waitMs);
    return { waitMs, cost, requests, tokens, active };
  }
}

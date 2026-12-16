import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import { graphGenerator } from './matcher.js';
// Reserve a whole bounded call before sending it. Unknown usage keeps the reservation.
const reserve = `
local key, tokens, limit = KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2])
local used = tonumber(redis.call('get', key) or '0')
if used + tokens > limit then return 0 end
redis.call('incrby', key, tokens)
redis.call('expire', key, 172800)
return 1`;
export class GraphBudgetExhausted extends Error {
}
export function budgetedGenerator(redis: Redis, config: AppConfig, logger: FastifyBaseLogger) {
  const generate = graphGenerator(config);
  return async (...args: Parameters<typeof generate>) => {
    const [body, , signal] = args, extract = 'step' in body && body.step === 'extract';
    const tokens = extract ? 4352 : 2176;
    const bucket = Math.floor(Date.now() / 86400000);
    const key = config.queuePrefix + ':{asset-graph-budget}:' + bucket;
    if (await redis.eval(reserve, 1, key, tokens, config.assetGraphDailyTokens ?? 2_000_000) !== 1)
      throw new GraphBudgetExhausted('ASSET_GRAPH_DAILY_BUDGET');
    signal.throwIfAborted();
    const result = await generate(...args);
    const usage = result.usage as {
      input?: number;
      output?: number;
    } | undefined;
    if (usage && Number.isSafeInteger(usage.input) && Number.isSafeInteger(usage.output) && usage.input! > 0 && usage.output! >= 0) {
      const refund = Math.max(0, tokens - usage.input! - usage.output!);
      if (refund)
        await redis.decrby(key, refund).catch(() => undefined);
      logger.info({ event: 'asset_graph.model_usage', step: extract ? 'extract' : 'select', inputTokens: usage.input, outputTokens: usage.output }, 'Asset graph usage');
    }
    return result;
  };
}

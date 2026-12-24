import type pg from 'pg';
import { JevError } from '../../lib/jev/index.js';
import { readWorldArticle, type WorldReader } from '../external-world/read.js';
import type { Article, ArticleTagger } from './contracts.js';
import { claimJob, finishJob, loadCatalog, releaseJob, type Job } from './repository.js';

export type ArticleReader = (job: Job, signal: AbortSignal) => Promise<Article>;

export function worldReader(store: WorldReader): ArticleReader {
  return async (job,signal) => {
    const article = await readWorldArticle(store,Number(job.article_id),signal);
    if (!article || article.head.material_state !== 'complete' || article.head.input_hash !== job.input_hash)
      throw new Error('TAGGING_SOURCE_UNAVAILABLE');
    const prefix = article.head.platform + ':topic:';
    const sources = job.source_keys.filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
    return {
      title: article.head.title_raw,
      text: article.parts.map(p => p.text).join('\n\n'),
      topics: JSON.parse(article.head.topics_json) as string[],
      sourceTagIds: [...new Set(sources)],
    };
  };
}

export async function processNext(pool: pg.Pool, read: ArticleReader, tagger: ArticleTagger, stop: AbortSignal) {
  stop.throwIfAborted();
  const job = await claimJob(pool);
  if (!job) return false;
  try {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(75_000)]);
    const catalog = await loadCatalog(pool);
    if (!catalog.length) throw new Error('TAGGING_EMPTY_CATALOG');
    const article = await read(job,signal);
    signal.throwIfAborted();
    const result = await tagger.classify(article,catalog,signal);
    signal.throwIfAborted();
    await finishJob(pool,job,catalog,tagger.version,result);
    return true;
  } catch (error) {
    // Explicit service refusals do not exhaust the article's error budget. A timeout
    // or connection failure may follow a paid submission, so keep those retries bounded.
    const unavailable = error instanceof JevError && (error.retryable || error.code==='JEV_PROVIDER_ERROR');
    await releaseJob(pool,job,stop.aborted ? 'cancelled' : unavailable
      ? {retryAfterMs:Math.max(60_000,error.retryAfterMs ?? 0)} : 'failed');
    throw error;
  }
}

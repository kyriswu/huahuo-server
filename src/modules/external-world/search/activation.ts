import { advanceCodePoints } from '../../../lib/document-processing/source-spans.js';
import { ServiceHttpError } from '../../../integrations/http-client.js';
import { SearchIndexError } from '../../../lib/search-index/types.js';
import { worldToken, type WorldExpansionPort } from '../../../lib/search-index/world-recall.js';
import { worldTerms } from '../material.js';
import { hopBudget, type WorldSearchPlan } from './policy.js';
import type { Verified } from './ranking.js';

const sentences = new Intl.Segmenter('zh',{granularity:'sentence'});
const noise = new Set(('这个 那个 一个 什么 怎么 为什么 如何 如果 可以 还是 已经 他们 我们 自己 这些 没有 '+
  '因为 所以 非常 其实 就是 大家 现在 比较 其中 有些 但是 还有 它的 他的 她的 你要 我要 我想 '+
  '你们 咱们 那些 一些 一家 第一 第二 第三 第四 相关 话题 视频 评论 真的 一下 这样 '+
  'the and for this that you are was with from have not').split(' '));
const words = (s:string) => worldTerms(s).split(' ');
const useful = (s:string) => s.length>=2 && s.length<=64 && worldToken.test(s) &&
  !noise.has(s) && !/^\p{N}+$/u.test(s) && !/^(.)\1+$/u.test(s);
const model = (t:string) => /[a-z]/u.test(t) && /[0-9]/u.test(t);
const suffix = /^(视觉|传感器|系统|引擎|芯片|算法|相机|科技|公司|大学|研究院)$/u;

interface Sentence { start:number; end:number; shared:string[] }
interface LocalTerm {
  term:string;
  tf:number;
  mentions:Sentence[];
  title:boolean;
  priority:number;
}
export interface Activation {
  term:string;
  weight:number;
  seedId:number;
  start:number;
  end:number;
}

function* spans(text:string) {
  for (const {index,segment} of sentences.segment(text)) {
    const limit = index + segment.length;
    for (let start=index;start<limit;) {
      const end = advanceCodePoints(text,start,limit,120);
      yield {start,end,text:text.slice(start,end)};
      start=end;
    }
  }
}

// Preserve the source sentence's UTF-16 interval. Normalization can change string length.
function extract(row:Verified, original:Set<string>, question:string[], used:Set<string>) {
  const {text,citation} = row.evidence;
  const title = ' '+worldTerms(row.head.title_raw.slice(0,1024))+' ';
  const terms = new Map<string,LocalTerm>();
  for (const span of spans(text)) {
    const tokens = words(span.text);
    const mention = {start:citation.start+span.start,end:citation.start+span.end,
      shared:question.filter(t=>tokens.includes(t))};
    const quoted = [...span.text.matchAll(/[“「《"]([^”」》"]{2,40})[”」》"]/gu)].map(m=>worldTerms(m[1]!));
    for (let i=0;i<tokens.length;) {
      const first=tokens[i]!;
      if (!useful(first) && !/^[a-z]$/u.test(first)) { i++; continue; }
      let length = 1;
      for (const n of [3,2]) {
        const parts = tokens.slice(i,i+n);
        if (parts.length!==n || !parts.every(t=>worldToken.test(t) && t.length<=64 && !noise.has(t))) continue;
        const phrase = parts.join(' ');
        const isCode = /^[a-z]{1,12}$/u.test(first) && /^\d+[a-z]*$/u.test(parts[1]!) &&
          (n===2 || /^[a-z]{1,5}$/u.test(parts[2]!));
        const isName = parts.every(useful) && title.includes(' '+phrase+' ') &&
          parts.every(t=>/^[a-z]+$/u.test(t));
        if (isCode || isName || quoted.includes(phrase) || (n===2 && useful(first) && suffix.test(parts[1]!))) {
          length=n;
          break;
        }
      }
      const parts=tokens.slice(i,i+length);
      i+=length;
      const term=parts.join(' ');
      if ((length===1 && !useful(term)) || parts.every(t=>original.has(t)) || used.has(term)) continue;
      const current = terms.get(term) ?? {term,tf:0,mentions:[],title:title.includes(' '+term+' '),priority:0};
      current.tf++;
      if (current.mentions.at(-1)!==mention) current.mentions.push(mention);
      current.priority=Math.max(current.priority,mention.shared.length);
      terms.set(term,current);
    }
  }
  return [...terms.values()].sort((a,b)=>b.priority-a.priority || Number(model(b.term))-Number(model(a.term)) ||
    Number(b.title)-Number(a.title) || b.tf-a.tf || b.term.split(' ').length-a.term.split(' ').length ||
    a.mentions[0]!.start-b.mentions[0]!.start);
}

export class StatisticsUnavailable extends Error {}

/** Request-local physical body counts. They influence priority only, never visibility. */
export class BodyFrequencies {
  private readonly counts = new Map<string|undefined,number>();
  calls = 0;
  constructor(private readonly index:WorldExpansionPort) {}

  private async count(term:string|undefined,signal:AbortSignal) {
    try {
      return await this.index.countBody(term,signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SearchIndexError || error instanceof ServiceHttpError || error instanceof TypeError) {
        throw new StatisticsUnavailable();
      }
      throw error;
    }
  }

  hasOtherBody(term:string) {
    return (this.counts.get(term) ?? 0)>1;
  }

  async load(terms:string[],signal:AbortSignal) {
    const missing = [...new Set([undefined,...terms])].filter(t=>!this.counts.has(t));
    if (this.calls+missing.length>hopBudget.counts) throw new StatisticsUnavailable();
    for (let i=0;i<missing.length;i+=hopBudget.concurrent) {
      signal.throwIfAborted();
      const batch = missing.slice(i,i+hopBudget.concurrent);
      this.calls+=batch.length;
      const counts = await Promise.all(batch.map(t=>this.count(t,signal)));
      batch.forEach((t,j)=>this.counts.set(t,counts[j]!));
    }
    const total = this.counts.get(undefined)!;
    if (!total || [...this.counts.values()].some(n=>!Number.isSafeInteger(n) || n<0 || n>total)) {
      throw new StatisticsUnavailable();
    }
    return (term:string) => {
      const df = this.counts.get(term);
      if (df===undefined) throw new StatisticsUnavailable();
      return df ? Math.log1p((total-df+0.5)/(df+0.5)) : 0;
    };
  }
}

export async function activate(plan:WorldSearchPlan, seeds:Verified[], used:Set<string>, frequencies:BodyFrequencies,
  signal:AbortSignal):Promise<Activation[]> {
  const max = Math.max(0,...seeds.map(s=>s.evidence.evidenceScore ?? 0));
  if (!max) return [];
  const question = plan.terms.slice(0,hopBudget.questionTerms);
  const original = new Set([...plan.terms,...words(plan.question)]);
  const lists = seeds.map(seed=>extract(seed,original,question,used));
  const shortlist = new Set<string>();
  for (let i=0;lists.some(list=>i<list.length) && shortlist.size<hopBudget.shortlist;i++) {
    for (const list of lists) {
      if (list[i]) shortlist.add(list[i]!.term);
      if (shortlist.size===hopBudget.shortlist) break;
    }
  }
  if (!shortlist.size) return [];
  const idf = await frequencies.load([...question,...shortlist],signal);
  const best = new Map<string,Activation>();
  for (const [i,list] of lists.entries()) {
    const seed = seeds[i]!;
    const w = 0.5 + 0.5 * (seed.evidence.evidenceScore ?? 0) / max;
    for (const {term,tf,mentions} of list) {
      if (!shortlist.has(term) || !idf(term)) continue;
      for (const {shared,start,end} of mentions) {
        const g = shared.reduce((sum,t)=>sum+idf(t),0);
        const weight = w * (1+Math.log(tf)) * idf(term) * (1+g);
        if (weight>(best.get(term)?.weight ?? 0)) best.set(term,{term,weight,seedId:seed.hit.id,start,end});
      }
    }
  }
  const order = seeds.map(s=>s.hit.id);
  // A singleton can still link to another title or topic, but its only body match is the seed.
  return [...best.values()].sort((a,b)=>Number(frequencies.hasOtherBody(b.term))-Number(frequencies.hasOtherBody(a.term)) ||
    b.weight-a.weight || order.indexOf(a.seedId)-order.indexOf(b.seedId) ||
    a.start-b.start || (a.term<b.term?-1:a.term>b.term?1:0)).slice(0,hopBudget.terms);
}

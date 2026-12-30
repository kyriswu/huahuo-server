import { setTimeout as delay } from 'node:timers/promises';
import { digest } from '../../lib/crypto.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { canLookup, localCandidate } from './candidate.js';
import { isAllowedLink } from './probe.js';
import { linkKey, type LinkRepository, type SavedLink } from './repository.js';
import type { LinkProbe, LinkTarget, Lookup } from './types.js';

interface Services {
  store: Pick<LinkRepository,'read'|'save'>;
  cache: Dependencies['cache'];
  prefix: string;
  probe: LinkProbe;
  lookup: Lookup;
  collected?: (id:string,signal:AbortSignal)=>Promise<string|undefined>;
}

type Report = (stage:string,outcome:string,platform?:LinkTarget['platform'],durationMs?:number)=>void;
type Verify = (paid?:boolean) => Promise<boolean>;
function savedTarget(target:LinkTarget,link:SavedLink):LinkTarget {
  return {...target,itemId:link.itemId,...(link.partId && {partId:link.partId})};
}

interface Pending {
  clients: Set<Verify>;
  controller: AbortController;
  result: Promise<string | undefined>;
}

// Never share the first caller's authorization. Coalesce the network work
// only, then recheck each caller's session before issuing a redirect.
export class ExternalLinks {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly deps:Services) {}

  async open(target:LinkTarget,signal:AbortSignal,checkSession:Verify,report:Report=()=>{}):Promise<string|undefined> {
    if (signal.aborted || !isAllowedLink(target.platform,target.sourceUrl)) {
      report('source','unavailable');
      return;
    }
    const key=linkKey(target);
    report('source','accepted',target.platform);
    let current=this.pending.get(key);
    if (current) report('acquire','in_flight',target.platform);
    if (!current) {
      const controller=new AbortController(),clients=new Set<Verify>();
      const authorized:Verify=async paid=>{
        for (const verify of clients) if (await verify(paid)) return true;
        return false;
      };
      const result=this.resolve(target,authorized,AbortSignal.any([controller.signal,AbortSignal.timeout(20_000)]),report)
        .finally(()=>{ if (this.pending.get(key)?.clients===clients) this.pending.delete(key); });
      current={controller,clients,result};
      this.pending.set(key,current);
    }
    let failure:unknown;
    const verify:Verify=async paid=>{
      if (signal.aborted) return false;
      try { return await checkSession(paid) && !signal.aborted; }
      catch (error) { failure=error; return false; }
    };
    current.clients.add(verify);
    let cancel!:()=>void;
    const cancelled=new Promise<undefined>(resolve=>{cancel=()=>resolve(undefined);});
    signal.addEventListener('abort',cancel,{once:true});
    try {
      const url=await Promise.race([current.result,cancelled]);
      if (failure) throw failure;
      if (!url || signal.aborted) return;
      if (await checkSession() && !signal.aborted) return url;
    } finally {
      signal.removeEventListener('abort',cancel);
      current.clients.delete(verify);
      if (!current.clients.size && this.pending.get(key)===current) {
        this.pending.delete(key);
        current.controller.abort();
      }
    }
  }

  private verificationKey(target:LinkTarget,url:string,itemId:string,partId?:string) {
    return this.deps.prefix+':links:verified:'+digest(JSON.stringify([linkKey(target),url,itemId,partId??'']));
  }

  private async remember(key:string) {
    // This only caches a successful page probe. Never cache authorization.
    await this.deps.cache?.set(key,'verified','EX',300).catch(()=>undefined);
  }

  private async resolve(target:LinkTarget,authorized:Verify,signal:AbortSignal,report:Report) {
    const {store,cache,prefix}=this.deps;
    const previous=await store.read(target);
    const known=previous ? savedTarget(target,previous) : target;
    const collected=known.platform==='xiaohongshu' && known.scope==='public' && known.itemId
      ? this.deps.collected : undefined;
    let allowLookup=!previous;
    const log=(stage:string,outcome:string,start?:number)=>
      report(stage,outcome,target.platform,start===undefined?undefined:Math.round(performance.now()-start));
    const probe=async(url:string)=>{
      const start=performance.now();
      const verdict=await this.deps.probe(known,url,signal);
      log('probe',verdict.status==='unavailable' ? verdict.reason??'unverified' : verdict.status,start);
      return verdict;
    };
    if (previous) {
      if (!isAllowedLink(target.platform,previous.url)) return;
      const cached=this.verificationKey(target,previous.url,previous.itemId,previous.partId);
      const host=new URL(previous.url).hostname;
      const legacyPage = target.platform==='bilibili' && host!=='m.bilibili.com';
      if (!legacyPage && await cache?.get(cached).catch(()=>null)==='verified') {
        log('verification_cache','hit');
        return previous.url;
      }
      const verdict=await probe(previous.url);
      if (verdict.status==='available') {
        if (verdict.itemId!==previous.itemId) return;
        if (verdict.verifiedUrl && verdict.verifiedUrl!==previous.url) {
          if (!isAllowedLink(target.platform,verdict.verifiedUrl) || !await authorized()) return;
          signal.throwIfAborted();
          if (!await store.save(target,previous.itemId,verdict.verifiedUrl,previous,verdict.partId)) {
            return this.winner(target,previous,signal);
          }
          await this.remember(this.verificationKey(target,verdict.verifiedUrl,previous.itemId,previous.partId??verdict.partId));
          return verdict.verifiedUrl;
        }
        await this.remember(cached);
        return previous.url;
      }
      allowLookup=verdict.status==='expired';
      if (!allowLookup && !collected) return;
    }
    // An inconclusive check may use a different, already collected URL, never a paid refresh.
    if (!cache) { log('cache','unavailable'); return; }
    signal.throwIfAborted();
    // The lock and failure cooldown belong to a particular saved address. A
    // successful write naturally starts a new version with a different lock.
    const key=prefix+':links:'+linkKey(target)+':'+(previous ? digest(previous.ciphertext) : 'first');
    const owner=await cache.set(key,'busy','PX',30_000,'NX');
    if (!owner) {
      log('acquire','coalesced_or_cooldown');
      while (await cache.get(key)==='busy') await delay(150,undefined,{signal});
      return this.winner(target,previous,signal);
    }
    let cooldown=15_000;
    try {
      if ((await store.read(target))?.ciphertext!==previous?.ciphertext) return this.winner(target,previous,signal);
      const lookup=async()=>{
        if (!canLookup(known)) { log('lookup','unsupported_or_missing_identity'); return; }
        if (!await authorized(true)) {
          // A user-specific limit must not put this URL on cooldown for other users.
          cooldown=1;
          log('lookup','session_or_limit');
          return;
        }
        signal.throwIfAborted();
        const start=performance.now();
        const candidate=await this.deps.lookup({platform:known.platform,itemId:known.itemId},signal);
        log('lookup',candidate?'candidate':'empty',start);
        return candidate;
      };
      let url=localCandidate(known);
      let verified:Awaited<ReturnType<LinkProbe>> | undefined;
      if (collected && known.itemId && !url) {
        const start=performance.now();
        const staged=await collected(known.itemId,signal);
        log('collected',staged?'candidate':'miss',start);
        if (staged && staged!==previous?.url && isAllowedLink('xiaohongshu',staged)) {
          const check=await probe(staged);
          if (check.status==='available' && check.itemId===known.itemId) {
            url=staged;
            verified=check;
          }
        }
      }
      if (!url || url===previous?.url || (previous && url===known.sourceUrl)) {
        if (!allowLookup) return;
        url=await lookup();
      }
      if (!url || url===previous?.url || !isAllowedLink(target.platform,url)) return;
      const result=verified ?? await probe(url);
      if (result.status!=='available' || !result.itemId || (known.itemId && known.itemId!==result.itemId)) return;
      url=result.verifiedUrl ?? url;
      if (!isAllowedLink(target.platform,url)) return;
      if (!await authorized()) { log('authorize','revoked'); return; }
      signal.throwIfAborted();
      if (await store.save(target,result.itemId,url,previous,result.partId)) {
        await this.remember(this.verificationKey(target,url,result.itemId,known.partId??result.partId));
        log('save',previous?'refreshed':'first');
        return url;
      }
      return this.winner(target,previous,signal);
    } finally {
      // Never retry a failed paid operation immediately, even across API replicas.
      await cache.set(key,'finished','PX',cooldown).catch(()=>undefined);
    }
  }

  private async winner(target:LinkTarget,previous:SavedLink|undefined,signal:AbortSignal) {
    const current=await this.deps.store.read(target);
    if (!current || current.ciphertext===previous?.ciphertext) return;
    const result=await this.deps.probe(savedTarget(target,current),current.url,signal);
    if (result.status==='available' && result.itemId===current.itemId) {
      const url=result.verifiedUrl ?? current.url;
      if (isAllowedLink(target.platform,url)) return url;
    }
  }
}

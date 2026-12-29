import { setTimeout as delay } from 'node:timers/promises';
import { digest } from '../../lib/crypto.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import type { Scope } from '../identity/store.js';
import { canLookup, localCandidate } from './candidate.js';
import { isAllowedLink, probeLink } from './probe.js';
import { linkKey, type LinkRepository, type SavedLink } from './repository.js';
import type { LinkReference, LinkTarget, Lookup } from './types.js';

interface Services {
  source(scope:Scope,ref:LinkReference):Promise<LinkTarget | undefined>;
  store: Pick<LinkRepository,'read'|'save'>;
  cache: Dependencies['cache'];
  prefix: string;
  probe: typeof probeLink;
  lookup: Lookup;
}

function sameSource(a:LinkTarget,b?:LinkTarget) {
  return b && linkKey(a)===linkKey(b) && a.sourceUrl===b.sourceUrl && a.itemId===b.itemId;
}

type Verify = () => Promise<boolean>;
function savedTarget(target:LinkTarget,link:SavedLink):LinkTarget {
  return {...target,itemId:link.itemId,...(link.partId && {partId:link.partId})};
}

interface Pending {
  clients: Set<Verify>;
  controller: AbortController;
  result: Promise<string | undefined>;
}

// Never share the first caller's authorization. Coalesce the network work
// only, then recheck each caller's own reference before issuing a redirect.
export class ExternalLinks {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly deps:Services) {}

  async open(scope:Scope,ref:LinkReference,signal:AbortSignal):Promise<string | undefined> {
    const {source}=this.deps;
    const target=await source(scope,ref);
    if (!target || signal.aborted || !isAllowedLink(target.platform,target.sourceUrl)) return;
    const key=linkKey(target);
    let current=this.pending.get(key);
    if (!current) {
      const controller=new AbortController(),clients=new Set<Verify>();
      const authorized=async()=>{
        for (const verify of clients) if (await verify()) return true;
        return false;
      };
      const result=this.resolve(target,authorized,AbortSignal.any([controller.signal,AbortSignal.timeout(20_000)]))
        .finally(()=>{ if (this.pending.get(key)?.clients===clients) this.pending.delete(key); });
      current={controller,clients,result};
      this.pending.set(key,current);
    }
    let failure:unknown;
    const verify=async()=>{
      try { return !signal.aborted && !!sameSource(target,await source(scope,ref)) && !signal.aborted; }
      catch (error) { failure=error; return false; }
    };
    current.clients.add(verify);
    let cancel!:()=>void;
    const cancelled=new Promise<undefined>(resolve=>{cancel=()=>resolve(undefined);});
    signal.addEventListener('abort',cancel,{once:true});
    try {
      const url=await Promise.race([current.result,cancelled]);
      if (failure) throw failure;
      if (!url || signal.aborted || !sameSource(target,await source(scope,ref))) return;
      if (!signal.aborted) return url;
    } finally {
      signal.removeEventListener('abort',cancel);
      current.clients.delete(verify);
      if (!current.clients.size && this.pending.get(key)===current) {
        this.pending.delete(key);
        current.controller.abort();
      }
    }
  }

  private async resolve(target:LinkTarget,authorized:()=>Promise<boolean>,signal:AbortSignal) {
    const {store,probe,cache,prefix}=this.deps;
    const previous=await store.read(target);
    const known=previous ? savedTarget(target,previous) : target;
    if (previous) {
      const verdict=await probe(known,previous.url,signal);
      if (verdict.status==='available') return verdict.itemId===previous.itemId ? previous.url : undefined;
      if (verdict.status!=='expired') return;
    }
    // A missing record means first acquisition. No other probe failure can enter here.
    if (!cache) return;
    signal.throwIfAborted();
    // The lock and failure cooldown belong to a particular saved address. A
    // successful write naturally starts a new version with a different lock.
    const key=prefix+':links:'+linkKey(target)+':'+(previous ? digest(previous.ciphertext) : 'first');
    const owner=await cache.set(key,'busy','PX',30_000,'NX');
    if (!owner) {
      while (await cache.get(key)==='busy') await delay(150,undefined,{signal});
      return this.winner(target,previous,signal);
    }
    try {
      if ((await store.read(target))?.ciphertext!==previous?.ciphertext) return this.winner(target,previous,signal);
      let url=localCandidate(known);
      // An imported share is an initial candidate only. Once it has been
      // replaced, never cycle back to it on a later refresh.
      if (!url || url===previous?.url || (previous && url===known.sourceUrl)) {
        if (!canLookup(known) || !await authorized()) return;
        signal.throwIfAborted();
        url=await this.deps.lookup(known,signal);
      }
      if (!url || url===previous?.url || !isAllowedLink(target.platform,url)) return;
      const result=await probe(known,url,signal);
      if (result.status!=='available' || !result.itemId || (known.itemId && known.itemId!==result.itemId)) return;
      if (!await authorized()) return;
      signal.throwIfAborted();
      if (await store.save(target,result.itemId,url,previous,result.partId)) return url;
      return this.winner(target,previous,signal);
    } finally {
      // Never retry a failed paid operation immediately, even across API replicas.
      await cache.set(key,'finished','PX',15_000).catch(()=>undefined);
    }
  }

  private async winner(target:LinkTarget,previous:SavedLink|undefined,signal:AbortSignal) {
    const current=await this.deps.store.read(target);
    if (!current || current.ciphertext===previous?.ciphertext) return;
    const result=await this.deps.probe(savedTarget(target,current),current.url,signal);
    if (result.status==='available' && result.itemId===current.itemId) return current.url;
  }
}

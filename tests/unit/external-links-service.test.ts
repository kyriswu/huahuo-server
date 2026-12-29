import { describe,expect,it,vi } from 'vitest';
import { DomainError, type Scope } from '../../src/modules/identity/store.js';
import { ExternalLinks } from '../../src/modules/external-links/service.js';
import type { LinkTarget,Lookup } from '../../src/modules/external-links/types.js';
import type { probeLink } from '../../src/modules/external-links/probe.js';
import type { SavedLink } from '../../src/modules/external-links/repository.js';

const itemId='a'.repeat(24);
const target:LinkTarget={itemId,platform:'xiaohongshu',sourceUrl:'https://www.xiaohongshu.com/explore/'+itemId,
  title:'公开原题',scope:'public'};
const next='https://www.xiaohongshu.com/discovery/item/'+itemId+'?xsec_token=token';
const old:SavedLink={itemId,url:'https://xhslink.com/o/old',ciphertext:'v1',written:'2026-12-28'};
const available={status:'available' as const,itemId};
const expired={status:'expired' as const};
const scope={sessionId:'s',userId:'u',traceId:'t'};
const ref={sourceType:'article' as const,sourceId:'123'};

function setup(previous?:SavedLink) {
  const source=vi.fn<(scope:Scope)=>Promise<LinkTarget|undefined>>().mockResolvedValue(target);
  const store={read:vi.fn().mockResolvedValue(previous),save:vi.fn().mockResolvedValue(true)};
  const probe=vi.fn<typeof probeLink>().mockResolvedValue(available);
  const lookup=vi.fn<Lookup>().mockResolvedValue(next);
  const cache={get:vi.fn().mockResolvedValue('finished'),set:vi.fn().mockResolvedValueOnce('OK').mockResolvedValue(null)};
  const svc=new ExternalLinks({source,store,cache,prefix:'test',probe,lookup});
  return {source,store,probe,lookup,cache,svc,open:()=>svc.open(scope,ref,AbortSignal.timeout(2000))};
}

describe('opening the original work',()=>{
  it('obtains the first share from a bare source and verifies before inserting',async()=>{
    const job=setup();
    expect(await job.open()).toBe(next);
    expect(job.lookup).toHaveBeenCalledTimes(1);
    expect(job.probe).toHaveBeenCalledWith(target,next,expect.any(AbortSignal));
    expect(job.store.save).toHaveBeenCalledWith(target,itemId,next,undefined,undefined);
  });

  it('never treats an unverified short link as expired and never recursively refreshes',async()=>{
    const job=setup();
    job.source.mockResolvedValue({...target,sourceUrl:old.url});
    job.probe.mockResolvedValue(expired);
    expect(await job.open()).toBeUndefined();
    expect(job.lookup).not.toHaveBeenCalled();
    expect(job.store.save).not.toHaveBeenCalled();
  });

  it('opens a healthy address read-only and leaves ambiguous failures untouched',async()=>{
    const job=setup(old);
    expect(await job.open()).toBe(old.url);
    job.probe.mockResolvedValue({status:'unavailable'});
    expect(await job.open()).toBeUndefined();
    expect(job.lookup).not.toHaveBeenCalled();
    expect(job.cache.set).not.toHaveBeenCalled();
    expect(job.store.save).not.toHaveBeenCalled();
  });

  for(const [name,url] of [['same address',old.url],['wrong site','https://example.org/'],['no candidate',undefined]] as const) {
    it('keeps the previous record and cools down when the provider returns '+name,async()=>{
      const job=setup(old);
      job.probe.mockResolvedValue(expired);
      job.lookup.mockResolvedValue(url);
      expect(await job.open()).toBeUndefined();
      expect(await job.open()).toBeUndefined();
      expect(job.lookup).toHaveBeenCalledTimes(1);
      expect(job.store.save).not.toHaveBeenCalled();
    });
  }

  it('rejects a replacement for another work, even with a successful HTTP result',async()=>{
    const job=setup(old);
    job.probe.mockResolvedValueOnce(expired).mockResolvedValueOnce({...available,itemId:'b'.repeat(24)});
    expect(await job.open()).toBeUndefined();
    expect(job.store.save).not.toHaveBeenCalled();
  });

  it('does not reuse the original short code on a subsequent refresh',async()=>{
    const job=setup({...old,url:next});
    const replacement=next+'-refreshed';
    job.source.mockResolvedValue({...target,sourceUrl:old.url});
    job.probe.mockResolvedValueOnce(expired);
    job.lookup.mockResolvedValue(replacement);
    expect(await job.open()).toBe(replacement);
    expect(job.lookup).toHaveBeenCalledTimes(1);
    expect(job.probe).toHaveBeenLastCalledWith(expect.objectContaining({itemId}),replacement,expect.any(AbortSignal));
  });

  it('does not deliver or save a new URL after revocation during the request',async()=>{
    const job=setup(old);
    job.probe.mockResolvedValueOnce(expired);
    job.lookup.mockImplementation(async()=>{job.source.mockResolvedValue(undefined);return next;});
    expect(await job.open()).toBeUndefined();
    expect(job.store.save).not.toHaveBeenCalled();
  });

  for (const reason of ['disconnected','signed out']) {
    it('keeps another authorized caller when the first has '+reason,async()=>{
      const job=setup(old);
      const first=new AbortController();
      const other={...scope,userId:'other',sessionId:'other-session'};
      job.probe.mockResolvedValueOnce(expired);
      job.lookup.mockImplementation(async()=>{
        if (reason==='disconnected') first.abort();
        else job.source.mockImplementation(async caller=>{
          if (caller.userId===scope.userId) throw new DomainError(401,'UNAUTHORIZED');
          return target;
        });
        return next;
      });
      const [a,b]=await Promise.allSettled([
        job.svc.open(scope,ref,first.signal),job.svc.open(other,ref,AbortSignal.timeout(2000)),
      ]);
      expect(a).toMatchObject(reason==='disconnected' ? {status:'fulfilled',value:undefined}
        : {status:'rejected',reason:{statusCode:401}});
      expect(b).toEqual({status:'fulfilled',value:next});
      expect(job.lookup).toHaveBeenCalledTimes(1);
      expect(job.store.save).toHaveBeenCalledTimes(1);
    });
  }

  it('checks the concurrent winner instead of handing out a losing link',async()=>{
    const job=setup(old);
    const winner={...old,url:next+'2',ciphertext:'v2'};
    job.probe.mockResolvedValueOnce(expired);
    job.store.save.mockImplementation(async()=>{job.store.read.mockResolvedValue(winner);return false;});
    expect(await job.open()).toBe(winner.url);
    expect(job.probe).toHaveBeenLastCalledWith(target,winner.url,expect.any(AbortSignal));
    expect(job.lookup).toHaveBeenCalledTimes(1);
  });
});

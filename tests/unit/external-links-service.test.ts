import { describe,expect,it,vi } from 'vitest';
import { DomainError } from '../../src/modules/identity/store.js';
import { ExternalLinks } from '../../src/modules/external-links/service.js';
import type { LinkProbe,LinkTarget,Lookup } from '../../src/modules/external-links/types.js';
import type { SavedLink } from '../../src/modules/external-links/repository.js';

const itemId='a'.repeat(24);
const target:LinkTarget={itemId,platform:'xiaohongshu',sourceUrl:'https://www.xiaohongshu.com/explore/'+itemId,
  scope:'public'};
const next='https://www.xiaohongshu.com/discovery/item/'+itemId+'?xsec_token=token';
const old:SavedLink={itemId,url:'https://xhslink.com/o/old',ciphertext:'v1',written:'2026-12-28'};
const available={status:'available' as const,itemId};
const expired={status:'expired' as const};

function setup(previous?:SavedLink, collected?:(id:string,signal:AbortSignal)=>Promise<string|undefined>) {
  const session=vi.fn<()=>Promise<boolean>>().mockResolvedValue(true);
  const store={read:vi.fn().mockResolvedValue(previous),save:vi.fn().mockResolvedValue(true)};
  const probe=vi.fn<LinkProbe>().mockResolvedValue(available);
  const lookup=vi.fn<Lookup>().mockResolvedValue(next);
  const cache={get:vi.fn().mockResolvedValue('finished'),set:vi.fn().mockResolvedValueOnce('OK').mockResolvedValue(null)};
  const svc=new ExternalLinks({store,cache,prefix:'test',probe,lookup,...(collected && {collected})});
  return {session,store,probe,lookup,cache,svc,open:(input=target)=>svc.open(input,AbortSignal.timeout(2000),session)};
}

describe('opening the original work',()=>{
  it('rechecks a saved desktop link before replacing it with a verified mobile page',async()=>{
    const desktop='https://www.bilibili.com/video/BV123?p=2';
    const mobile='https://m.bilibili.com/video/BV123?p=2';
    const input:LinkTarget={platform:'bilibili',sourceUrl:desktop,itemId:'BV123',scope:'public',partId:'2'};
    const previous={...old,url:desktop,itemId:'BV123',partId:'2'};
    const job=setup(previous);
    job.cache.get.mockResolvedValue('verified');
    job.probe.mockResolvedValue({status:'available',itemId:'BV123',verifiedUrl:mobile});
    expect(await job.open(input)).toBe(mobile);
    expect(job.store.save).toHaveBeenCalledWith(input,'BV123',mobile,previous,undefined);
    expect(job.lookup).not.toHaveBeenCalled();
  });

  it('keeps the signed destination scoped to the verified short link',async()=>{
    const job=setup();
    const input:LinkTarget={platform:'xiaohongshu',sourceUrl:old.url,scope:'url:short'};
    job.probe.mockResolvedValue({...available,verifiedUrl:next});
    expect(await job.open(input)).toBe(next);
    expect(job.store.save).toHaveBeenCalledWith(input,itemId,next,undefined,undefined);
    expect(job.lookup).not.toHaveBeenCalled();
  });

  it('sends only the identity to the worker and reports a safe probe timeout',async()=>{
    const job=setup();
    job.probe.mockResolvedValue({status:'unavailable',reason:'timeout'});
    const report=vi.fn();
    expect(await job.svc.open(target,AbortSignal.timeout(2000),job.session,report)).toBeUndefined();
    expect(job.lookup).toHaveBeenCalledWith({platform:'xiaohongshu',itemId},expect.anything());
    expect(job.store.save).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith('probe','timeout','xiaohongshu',expect.any(Number));
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/xsec_token|可信原题|https|example/u);
  });

  it('does not query or write on an ambiguous failure before the first verified address',async()=>{
    const job=setup();
    job.probe.mockResolvedValue({status:'unavailable'});
    expect(await job.open({...target,sourceUrl:old.url})).toBeUndefined();
    expect(job.lookup).not.toHaveBeenCalled();
    expect(job.store.save).not.toHaveBeenCalled();
  });

  it('checks the collected note before reserving a paid lookup and never uses it for signed inputs',async()=>{
    const collected=vi.fn().mockResolvedValue(next);
    const job=setup(undefined,collected);
    expect(await job.open()).toBe(next);
    expect(collected).toHaveBeenCalledExactlyOnceWith(itemId,expect.any(AbortSignal));
    expect(job.probe).toHaveBeenCalledTimes(1);
    expect(job.lookup).not.toHaveBeenCalled();
    expect(job.store.save).toHaveBeenCalledWith(target,itemId,next,undefined,undefined);
    const direct=setup(undefined,collected);
    expect(await direct.open({...target,scope:'url:signed',sourceUrl:next})).toBe(next);
    expect(collected).toHaveBeenCalledTimes(1);
  });

  it('discards an unmatched candidate and keeps first acquisition available for historical records',async()=>{
    const job=setup(undefined,async()=>next+'-bad');
    job.probe.mockResolvedValueOnce({status:'available',itemId:'b'.repeat(24)});
    expect(await job.open()).toBe(next);
    expect(job.lookup).toHaveBeenCalledTimes(1);
    expect(job.store.save).toHaveBeenCalledExactlyOnceWith(target,itemId,next,undefined,undefined);
  });

  it('only replaces a previously verified URL with a different, verified candidate on ambiguous failure',async()=>{
    const job=setup(old,async()=>next);
    job.probe.mockResolvedValueOnce({status:'unavailable'});
    expect(await job.open()).toBe(next);
    expect(job.lookup).not.toHaveBeenCalled();
    expect(job.store.save).toHaveBeenCalledWith(target,itemId,next,old,undefined);
    const failed=setup(old,async()=>next);
    failed.probe.mockResolvedValue({status:'unavailable'});
    expect(await failed.open()).toBeUndefined();
    expect(failed.lookup).not.toHaveBeenCalled();
    expect(failed.store.save).not.toHaveBeenCalled();
  });

  it('obtains the first share from a bare source and verifies before inserting',async()=>{
    const job=setup();
    expect(await job.open()).toBe(next);
    expect(job.lookup).toHaveBeenCalledTimes(1);
    expect(job.probe).toHaveBeenCalledWith(target,next,expect.any(AbortSignal));
    expect(job.store.save).toHaveBeenCalledWith(target,itemId,next,undefined,undefined);
  });

  it('never treats an unverified short link as expired and never recursively refreshes',async()=>{
    const job=setup();
    job.probe.mockResolvedValue(expired);
    expect(await job.open({platform:'xiaohongshu',sourceUrl:old.url,scope:'url:unknown'})).toBeUndefined();
    expect(job.lookup).not.toHaveBeenCalled();
    expect(job.store.save).not.toHaveBeenCalled();
  });

  it('opens a healthy address read-only and leaves ambiguous failures untouched',async()=>{
    const job=setup(old);
    expect(await job.open()).toBe(old.url);
    job.probe.mockResolvedValue({status:'unavailable'});
    expect(await job.open()).toBeUndefined();
    expect(job.lookup).not.toHaveBeenCalled();
    expect(job.cache.set).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(':verified:'),'verified','EX',300);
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
    job.probe.mockResolvedValueOnce(expired);
    job.lookup.mockResolvedValue(replacement);
    expect(await job.open({...target,sourceUrl:old.url})).toBe(replacement);
    expect(job.lookup).toHaveBeenCalledTimes(1);
    expect(job.probe).toHaveBeenLastCalledWith(expect.objectContaining({itemId}),replacement,expect.any(AbortSignal));
  });

  it('only consumes a lookup allowance for a paid acquisition and stops if exhausted',async()=>{
    const job=setup();
    job.session.mockResolvedValue(false);
    expect(await job.open()).toBeUndefined();
    expect(job.session).toHaveBeenCalledWith(true);
    expect(job.lookup).not.toHaveBeenCalled();
    expect(job.store.save).not.toHaveBeenCalled();
    const cached=setup(old);
    cached.cache.get.mockResolvedValue('verified');
    expect(await cached.open()).toBe(old.url);
    expect(cached.session).not.toHaveBeenCalledWith(true);
  });

  it('does not deliver or save a new URL after revocation during the request',async()=>{
    const job=setup(old);
    job.probe.mockResolvedValueOnce(expired);
    job.lookup.mockImplementation(async()=>{job.session.mockRejectedValue(new DomainError(401,'UNAUTHORIZED'));return next;});
    await expect(job.open()).rejects.toMatchObject({statusCode:401});
    expect(job.store.save).not.toHaveBeenCalled();
  });

  for (const reason of ['disconnected','signed out']) {
    it('keeps another authorized caller when the first has '+reason,async()=>{
      const job=setup(old);
      const first=new AbortController();
      const other=async()=>true;
      job.probe.mockResolvedValueOnce(expired);
      job.lookup.mockImplementation(async()=>{
        if (reason==='disconnected') first.abort();
        else job.session.mockRejectedValue(new DomainError(401,'UNAUTHORIZED'));
        return next;
      });
      const [a,b]=await Promise.allSettled([
        job.svc.open(target,first.signal,job.session),job.svc.open(target,AbortSignal.timeout(2000),other),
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

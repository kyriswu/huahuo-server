import {describe,expect,it,vi} from 'vitest';
import { createGraphReadGate } from '../../src/modules/asset-graph/query.js';

describe('asset graph read admission',()=>{
  it('reserves checkout capacity, lets a different account through, and drops cancelled waiters',async()=>{
    const gate=createGraphReadGate(6);
    const signal=new AbortController().signal;
    let release!:()=>void;
    const held=new Promise<void>(resolve=>{release=resolve;});
    const read=vi.fn(()=>held);
    const running=[gate('a',signal,read),gate('a',signal,read)];
    const cancelled=new AbortController();
    const abandoned=vi.fn(async()=>undefined);
    const waiting=gate('a',cancelled.signal,abandoned);
    const other=vi.fn(async()=>42);
    const admitted=gate('b',signal,other);
    const check=expect(waiting).rejects.toMatchObject({name:'AbortError'});
    cancelled.abort();
    try {
      await check;
      expect(await admitted).toBe(42);
      expect(abandoned).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await Promise.all(running);
    }
  });

  it('rejects excess waiting reads without invoking the database operation',async()=>{
    const gate=createGraphReadGate(2), controller=new AbortController();
    let release!:()=>void;
    const held=new Promise<void>(resolve=>{release=resolve;});
    const running=gate('a',controller.signal,()=>held);
    const pending=vi.fn(async()=>undefined);
    const waiters=Array.from({length:4},()=>gate('a',controller.signal,pending).catch(()=>undefined));
    try {
      await expect(gate('a',controller.signal,pending)).rejects.toMatchObject({statusCode:503,code:'ASSET_GRAPH_BUSY'});
      expect(pending).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      release();
      await Promise.allSettled([running,...waiters]);
    }
  });
});

import {describe,expect,it,vi} from 'vitest';
import { createGraphReadGate, createGraphTopologyReadGate, graphReadCapacity } from '../../src/modules/asset-graph/query.js';

describe('asset graph read admission',()=>{
  it('derives the panorama capacity from the API pool and reserves shared local-read slots',async()=>{
    expect([1,5,8,10,30].map(graphReadCapacity)).toEqual([
      {active:1,topology:1},{active:2,topology:1},{active:4,topology:2},{active:5,topology:3},{active:15,topology:10},
    ]);
    const shared=createGraphReadGate(10);
    const topology=createGraphTopologyReadGate(10,shared);
    const controller=new AbortController();
    let release!:()=>void;
    const held=new Promise<void>(resolve=>{release=resolve;});
    const read=vi.fn(()=>held);
    const running=['a','b','c'].map(user=>topology(user,controller.signal,read));
    const next=vi.fn(async()=>1);
    const waiting=topology('d',controller.signal,next);
    try{
      await vi.waitFor(()=>expect(read).toHaveBeenCalledTimes(3));
      expect(await Promise.all(['e','f'].map(user=>shared(user,controller.signal,async()=>42)))).toEqual([42,42]);
      await new Promise(resolve=>setTimeout(resolve,350));
      expect(next).not.toHaveBeenCalled();
      release();
      expect(await waiting).toBe(1);
    }finally{
      controller.abort();
      release();
      await Promise.allSettled([...running,waiting]);
    }
  });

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

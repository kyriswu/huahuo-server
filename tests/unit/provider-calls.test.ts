import { ProviderClient } from '../../src/integrations/data-providers/request.js';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { collectionRequest } from '../../src/integrations/collection/http.js';
import type { CallResult, StartCall } from '../../src/integrations/collection/types.js';
import { dataXSearch, justOneSearch, tikHubCollection } from '../../src/integrations/data-providers/catalog.js';
import { callCleaner, chargeRule, collectionEndpoints, collectionRecorder } from '../../src/modules/data-providers/call-ledger.js';
import { collectionPrice, comparisonRates } from '../../src/modules/data-providers/call-pricing.js';
import { callRates } from '../../src/modules/data-providers/call-report.js';

const signal=new AbortController().signal;
const path=tikHubCollection.douyinSearch;
const params={keyword:'sensitive search'};
function receipt() {
  const finish=vi.fn<(result:CallResult)=>Promise<void>>(async()=>{});
  const startCall=vi.fn<StartCall>(async()=>finish);
  return {startCall,finish};
}

describe('collection API cost records',()=>{
  it('prices every registered collection path, with a distinct basis for the historical Bilibili search rate',()=>{
    expect(new Set(collectionEndpoints.map(op=>op.path)).size).toBe(23);
    for(const op of collectionEndpoints){
      const price=collectionPrice(op.path);
      if (op.provider==='tikhub') {
        const expensive=op.source==='xiaohongshu' || op.path===tikHubCollection.douyinSearch;
        expect(price).toEqual({unitPrice:expensive?'0.010':'0.001',priceBasis:'published'});
      } else if (op.provider==='dataxapi') {
        const expensive=op.source==='xiaohongshu' || op.path===dataXSearch.douyin;
        expect(price).toEqual({unitPrice:expensive?'0.020':'0.002',priceBasis:'published'});
      } else {
        expect(price).toEqual({unitPrice:op.source==='xiaohongshu'?'0.15':'0.10',
          priceBasis:op.path===justOneSearch.bilibili?'reference':'observed'});
      }
    }
    expect(collectionPrice('/api/unregistered')).toEqual({unitPrice:null,priceBasis:null});
  });
  it('lists seven editable DataXAPI rates and keeps the incomplete Bilibili directory comparison-only',async()=>{
    const query=vi.fn().mockResolvedValue({rows:[{path:dataXSearch.bilibili,unit_price:'0.004000',revision:2}]});
    const rates=(await callRates({query} as unknown as pg.Pool)).filter(row=>row.provider==='dataxapi');
    expect(rates).toHaveLength(8);
    expect(rates.filter(row=>!row.comparisonOnly && row.currency==='USD')).toHaveLength(7);
    expect(rates.find(row=>row.path===dataXSearch.bilibili)).toMatchObject({
      priceBasis:'manual',revision:2,unitPrice:'0.004000',comparisonOnly:false,
    });
    expect(rates.filter(row=>row.comparisonOnly)).toEqual(comparisonRates);
    expect(comparisonRates).toMatchObject([{path:'/v1/bilibili/videos/get',currency:'USD',unitPrice:'0.002'}]);
    expect(collectionPrice('/v1/bilibili/videos/get').unitPrice).toBeNull();
  });
  it('uses explicit DataXAPI billing metadata and records the USD estimate without logging private data',async()=>{
    const query=vi.fn().mockResolvedValue({rows:[{id:'1'}]});
    const startCall=collectionRecorder({query} as unknown as pg.Pool,vi.fn());
    const billing={amount:'0.020',currency:'USD'};
    for(const [meta,expected] of [
      [{billing},'billable'],[{billing,replayed:true},'free'],[{billing:{...billing,amount:0}},'free'],
      [{},'unknown'],[{billing:{...billing,currency:'CNY'}},'unknown'],
    ] as const){
      const request=collectionRequest(new ProviderClient('dataxapi','secret',async()=>Response.json({
        code:'ok',data:{},meta:{result_status:'complete',...meta},
      })));
      await request(dataXSearch.douyin,params,{signal,startCall});
      expect(query.mock.calls.at(-2)?.[1].slice(-4)).toEqual(['USD','0.020',7,'published']);
      expect(query.mock.calls.at(-1)?.[1].at(-1)).toBe(expected);
    }
    expect(JSON.stringify(query.mock.calls)).not.toMatch(/secret|sensitive/);
    expect(chargeRule('dataxapi',{httpStatus:200,vendorCode:0,outcome:'failed',elapsedMs:4})).toBe('unknown');
    expect(chargeRule('dataxapi',{httpStatus:200,dataXBilling:'billable',outcome:'failed',elapsedMs:4})).toBe('billable');
  });
  it('records only the approved request metadata, even for a paid unusable response',async()=>{
    const {startCall,finish}=receipt();
    const request=collectionRequest(new ProviderClient('tikhub','secret',async()=>new Response('invalid secret')));
    await expect(request(path,params,{signal,startCall,origin:{page:3,reason:'retry'}},'POST')).rejects.toThrow();
    expect(startCall.mock.calls).toEqual([[{provider:'tikhub',path,method:'POST',page:3,reason:'retry'}]]);
    expect(finish).toHaveBeenCalledTimes(1);
    const result=finish.mock.calls[0]![0];
    expect(result).toMatchObject({outcome:'failed',httpStatus:200});
    expect(chargeRule('tikhub',result)).toBe('billable');
    expect(JSON.stringify(finish.mock.calls)).not.toContain('secret');
  });
  it('never dispatches when the budget guard or durable reservation fails',async()=>{
    const fetchImpl=vi.fn<typeof fetch>();
    const {startCall}=receipt();
    const request=collectionRequest(new ProviderClient('tikhub','fixture',fetchImpl));
    await expect(request(path,params,{signal,startCall,beforeRequest:async()=>{throw new Error('budget');}},'POST'))
      .rejects.toThrow('budget');
    expect(startCall).not.toHaveBeenCalled();
    const warn=vi.fn();
    const db={query:vi.fn().mockRejectedValue(new Error('internal'))} as unknown as pg.Pool;
    const log=collectionRecorder(db,warn);
    await expect(request(path,params,{signal,startCall:log},'GET')).rejects.toThrow('WORLD_CALL_ENDPOINT_UNKNOWN');
    await expect(request(path,params,{signal,startCall:log},'POST')).rejects.toThrow('WORLD_CALL_LOG_UNAVAILABLE');
    expect(warn.mock.calls).toEqual([['PROVIDER_CALL_START_FAILED']]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('does not repeat a successful vendor call if the final database update fails',async()=>{
    const query=vi.fn().mockResolvedValueOnce({rows:[{id:'1'}]}).mockRejectedValueOnce(new Error('internal'));
    const warn=vi.fn();
    const startCall=collectionRecorder({query} as unknown as pg.Pool,warn);
    const fetchImpl=vi.fn(async()=>Response.json({code:200,data:[]}));
    const request=collectionRequest(new ProviderClient('tikhub','fixture',fetchImpl));
    await expect(request(path,params,{signal,startCall},'POST')).resolves.toEqual([]);
    expect(warn.mock.calls).toEqual([['PROVIDER_CALL_FINISH_FAILED']]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(2);
  });
  it('distinguishes missing responses and explicit rejections from cancellations before dispatch',async()=>{
    const {startCall,finish}=receipt();
    const request=collectionRequest(new ProviderClient('tikhub','fixture',vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(new Response(null,{status:429}))));
    await expect(request(path,params,{signal,startCall},'POST')).rejects.toThrow();
    await expect(request(path,params,{signal,startCall},'POST')).rejects.toThrow();
    expect(finish.mock.calls.map(([result])=>chargeRule('tikhub',result))).toEqual(['unknown','free']);
    const controller=new AbortController();
    await expect(request(path,params,{signal:controller.signal,startCall:async()=>{controller.abort();return finish;}},'POST'))
      .rejects.toThrow();
    expect(finish.mock.calls[2]![0].outcome).toBe('cancelled');
    expect(chargeRule('tikhub',finish.mock.calls[2]![0])).toBe('free');
  });
  it('uses the JustOneAPI envelope code and excludes the query token',async()=>{
    const {startCall,finish}=receipt();
    const request=collectionRequest(new ProviderClient('justone','secret',vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({code:0,data:[]}))
      .mockResolvedValueOnce(Response.json({code:302}))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({code:0},{status:503}))));
    await request(justOneSearch.bilibili,params,{signal,startCall});
    for(let i=0;i<3;i++)await expect(request(justOneSearch.bilibili,params,{signal,startCall})).rejects.toThrow();
    expect(finish.mock.calls.map(([result])=>chargeRule('justone',result))).toEqual(['billable','free','unknown','unknown']);
    expect(JSON.stringify(startCall.mock.calls)).not.toMatch(/secret|sensitive/);
  });
  it('drains one batch per maintenance tick and retries failures until done for the Beijing day',async()=>{
    const now=vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-12-30T15:59:00Z'));
    try{
      const query=vi.fn().mockRejectedValueOnce(new Error('retry')).mockResolvedValueOnce({rowCount:1000})
        .mockResolvedValueOnce({rowCount:1}).mockResolvedValue({rowCount:0});
      const clean=callCleaner({query} as unknown as pg.Pool);
      await expect(clean()).rejects.toThrow('retry');
      await clean(); await clean(); await clean();
      expect(query).toHaveBeenCalledTimes(4);
      now.mockReturnValue(Date.parse('2026-12-30T16:00:00Z'));
      await clean();
      expect(query).toHaveBeenCalledTimes(6);
    }finally{now.mockRestore();}
  });
});

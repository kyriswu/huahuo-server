import { describe, expect, it } from 'vitest'
import {
  agentQuote, agentRates, asrQuote, catalog, change, clean, data, defaults, gearFee, model,
  primary, ragFee, rates, recording, reprice, resolve, routeCost, safeEdits, samples, scenes,
} from '../src/costs/pricing.js'

describe('成本清单的原价与试填值', () => {
  it('覆盖每个环节和创作任务，同一成本共用一个编号', () => {
    expect(data.items).toHaveLength(56)
    expect(catalog.length).toBe(Object.keys(defaults).length)
    for (const { id } of data.items) expect(rates[primary(id)]).toBeDefined()
    for (const { key } of data.agents) {
      for (const id of agentRates[key]) expect(rates[id]).toBeDefined()
    }
    expect(primary('C03')).toEqual('C02')
    expect(primary('F05')).toEqual('B02')
    expect(resolve()).toEqual(defaults)
    expect(defaults).toMatchObject({
      B02: .60, A01: .02, C02: .04, ipOne: 1, ipFull: 3, marketOne: 1.50, marketFull: 4,
      D04: null, D05: null, D06: null, H03: 431.09, H01: .15, A08: 1, txStandard: 3.2,
    })
  })

  it('每一项均可改动和单独撤销，原价不变', () => {
    const edits = {}
    for (const {id, initial} of catalog) {
      expect(change(edits, id, '123.456')).toBe(true)
      expect(resolve(edits)[id]).toBe(123.456)
      expect(defaults[id]).toBe(initial)
      delete edits[id]
      expect(resolve(edits)[id]).toBe(initial)
    }
  })

  it('空白不等于免费，忽略非法金额、未知项和无效的本机缓存', () => {
    expect(safeEdits({A01:0, B02:-1, C02:'', bogus:1, D04:null, D05:'0.01', E01:false}))
      .toEqual({A01:0, D05:.01})
    for (const v of [null, '', ' ', NaN, Infinity, -1, 1e13, 'no', [], {}, true]) {
      expect(clean('A01', v)).toBeUndefined()
    }
    expect(clean('toString', 1)).toBeUndefined()
    const edits = {A01: .3, D04: .9}
    expect(change(edits,'A01','')).toBe(false)
    expect(edits.A01).toBe(.3)
    expect(change(edits,'D04',0)).toBe(true)
    expect(resolve(edits).D04).toBe(0)
    expect(change(edits,'D04','')).toBe(true)
    expect(resolve(edits).D04).toBeNull()
    expect(change(edits,'A01','.02')).toBe(true)
    expect(edits).toEqual({})
  })

  it('分开计算转写时长和新增纲要的份数', () => {
    expect(recording(defaults)).toBe(.64)
    const p = resolve({B02:1.2, C02:.08})
    expect(recording(p,90,2)).toBeCloseTo(1.96)
    expect(recording(p,10,0)).toBeCloseTo(.20)
    expect(recording(p,0,2)).toBeCloseTo(.16)
    expect(recording(resolve())).toBe(.64)
  })

  it('主力算力与文档机时会联动，显式填写优先，撤销后恢复联动', () => {
    const edits = {gear2_0:6.08, docHour:2.401344}
    const p = resolve(edits)
    const q = asrQuote(p,1,60,50)
    expect(q.lo).toBeCloseTo(.246)
    expect(q.hi).toBeCloseTo(.3084)
    expect(q.mixed).toBeCloseTo(.2772)
    expect(p.B02).toBe(.6)
    expect(p.docPage).toBeCloseTo(defaults.docPage*2,10)
    expect(gearFee(p,0,0)).toEqual([])
    expect(gearFee(p,2,0)[0]).toBeCloseTo(6.08*1000/2111)
    change(edits,'docPage','.03')
    change(edits,'scene1_0',1)
    expect(resolve(edits).docPage*24).toBeCloseTo(.72)
    expect(asrQuote(resolve(edits),1,60).lo).toBeCloseTo(.06)
    delete edits.docPage
    delete edits.scene1_0
    expect(resolve(edits)).toEqual(p)
  })

  it('保留供应商的原币、重复调用和未发请求的路径', () => {
    const expected = [.1,.1,.2,.15,.3,.3,.45,.1,.1,.2,.1,.001,.001,.001,.01,.01,.002,.003,null,.01,.2,.15,.011,.01,.001]
    expect(samples.routes).toHaveLength(expected.length)
    samples.routes.forEach(({rates: steps,provider},i) => {
      const price = routeCost(defaults,steps)
      if (!steps.length) expect(price).toBeNull()
      else expect(price).toBeCloseTo(expected[i]*(provider==='TikHub'?7:1),10)
    })
    const p = resolve({jxTransfer:.50, tbPlay:.002, fx:8})
    expect(routeCost(p,['jxTransfer','jx','jxVideo'])).toBeCloseTo(.8)
    expect(routeCost(p,['tb','tbPlay','tbPlay'])).toBeCloseTo(.04)
    expect(routeCost(p,['pod'])).toBe(0)
  })

  it('模型费率独立于预算，缓存、检索与独立联网不重复计入', () => {
    const p = resolve({A01:10, ipOne:20, A05:.02, A06:.03})
    expect(model(p,{miss:4939,output:1220})).toBeCloseTo(.009819,10)
    expect(model(p,{miss:4939,output:1220,search:1,fetch:2},true)).toBeCloseTo(.099638,10)
    const [low,high] = agentQuote(p,{in:1000000,out:1000,net:1},50)
    expect(low).toBeCloseTo(.534)
    expect(high).toBeCloseTo(1.048)
    expect(ragFee(p)).toBeCloseTo(.0050125,9)
    expect(ragFee(resolve({C06:1,rerank:3}),10000,10000)).toBeCloseTo(.04,9)
  })
})

describe('实测快照与按现价复算', () => {
  it('所有有费用的样本组均能按采集费率还原，改价不覆盖原始金额', () => {
    expect(samples.scenes).toHaveLength(144)
    expect(Object.keys(scenes)).toHaveLength(samples.scenes.length)
    expect(Object.keys(samples.features).sort()).toEqual(data.items.map(q=>q.id).sort())
    const changed = resolve({hitPeak:.08,missPeak:4,outPeak:16,A05:.01,A06:.01})
    for (const s of samples.scenes) {
      expect(samples.features[s.feature]).toBeDefined()
      if (!s.known) {
        expect(reprice(changed,s)).toBeNull()
        continue
      }
      const original = s.avg
      expect(reprice(defaults,s)).toBeCloseTo(original,10)
      expect(reprice(changed,s)).toBeCloseTo(2*original,10)
      expect(s.avg).toBe(original)
    }
    expect(scenes.plain.avg).toBeCloseTo(.008228825455,10)
    expect(scenes.first60.avg).toBeCloseTo(.104426666667,10)
    expect(scenes.deep.avg).toBeCloseTo(1.452895466667,10)
  })

  it('按入口归集合计对齐账单，未公开请求明细和个人标识', () => {
    const entries = Object.values(samples.features)
    expect(entries.reduce((sum,f)=>sum+(f.total||0),0)).toBeCloseTo(samples.bill.amount,8)
    expect(samples.bill.amount).toBe(29.31810876)
    expect(entries.reduce((sum,f)=>sum+(f.calls||0),0)).toBe(947)
    expect(entries.reduce((sum,f)=>sum+(f.tasks||0),0)).toBe(435)
    expect(JSON.stringify(samples)).not.toMatch(/request_id|\/Users\/|\.jsonl|sk-[A-Za-z0-9_]{14,}|@|https?:\/\//)
  })
})

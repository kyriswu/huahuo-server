import { describe, expect, it } from 'vitest'
import { batches, checks, referenceIds } from '../src/costs/checks.js'
import { change, data, defaults, rates, resolve, safeEdits, samples } from '../src/costs/pricing.js'

describe('成本核对与场景参考', () => {
  it('按 8、6、6 对应清单的二十个不同编号，所有来源和底价可用', () => {
    const ids=batches.flatMap(([,keys])=>keys)
    expect(batches.map(([,keys])=>keys.length)).toEqual([8,6,6])
    expect(new Set(ids).size).toBe(20)
    expect(ids).toEqual(Object.keys(checks))
    expect(referenceIds).toHaveLength(12)
    for (const id of ids) {
      const c=checks[id]
      expect(rates[id]).toBeDefined()
      expect(c.keys.every(k=>Number.isFinite(defaults[k]))).toBe(true)
      expect(c.refs.every(k=>data.refs[k]?.[0])).toBe(true)
      for(const [label,quote] of c.scenarios) {
        expect(label).toBeTruthy()
        const cost=quote(defaults)
        expect(Number.isFinite(cost)).toBe(true)
        expect(cost).toBeGreaterThanOrEqual(0)
        const zero=resolve(Object.fromEntries(c.keys.map(k=>[k,0])))
        expect(quote(zero)).toBe(0)
      }
      if(c.auto)expect(defaults[id]).toBeCloseTo(c.scenarios[0][1](defaults),11)
      else expect(defaults[id]).toBeNull()
    }
  })

  it('保留耗时、两种币种和分批请求，不把千分钟、小时和 Token 混用', () => {
    expect(defaults.B01).toBeCloseTo(.039816*.72/3600,12)
    expect(defaults.B03).toBeCloseTo(.19804*.72/3600,12)
    expect(defaults.B04).toBeCloseTo(.108461*.72/3600,12)
    expect(defaults.B07).toBe(.1)
    expect(defaults.C07).toBe(.0003605)
    expect(defaults.C09).toBe(.000022875)
    expect(defaults.F04).toBe(.2)
    expect(defaults.F07).toBeCloseTo(.00980364,11)
    expect(defaults.F08).toBe(.000092625)
    expect(checks.F07.scenarios[1][1](defaults)).toBeCloseTo(.0352968,11)
    expect(checks.B07.scenarios[3][1](defaults)).toBeCloseTo(.45)
    expect(checks.F04.scenarios[2][1](defaults)).toBeCloseTo(.077)
    const p=resolve({fx:8,gear0_1:1.44,jd:.4,C06:.25,rerank:0})
    expect(p.F07).toBeCloseTo(.66*8*2122/1e6,12)
    expect(p.B03).toBeCloseTo(2*defaults.B03,12)
    expect(p.B07).toBe(.4)
    expect(p.C07).toBe(.000001)
    expect(p.C09).toBeCloseTo(2*defaults.C09,12)
    expect(p.F08).toBeCloseTo(2*defaults.F08,12)
    expect(p.B02).toBe(.60)
  })

  it('流量按 GB 加权，年费按月均，备份和共享资源不重复入账', () => {
    expect(defaults.H02).toBeCloseTo(14.99568775/31.691694,11)
    expect(defaults.H04).toBeCloseTo(786.44591428554/365*12/72,11)
    expect(defaults.pg).toBe(10.80)
    expect(checks.H05.scenarios[1][1](defaults)).toBeCloseTo(.847599569,11)
    expect(checks.H05.scenarios[3][1](defaults)).toBeCloseTo(10.610187832765,10)
    expect(checks.manticore.scenarios[0][1](defaults)).toBeCloseTo(9.092838776216,10)
    const cheaperDisk=resolve({ecsDisk200:0})
    expect(cheaperDisk.H04).toBeCloseTo(defaults.H04-defaults.ecsDisk200/72,11)
    expect(checks.H05.scenarios[3][1](cheaperDisk)).toBe(0)
    expect(cheaperDisk.H05).toBeNull()
    expect(resolve({ossNight:.2,ossDay:.2,rdsAnnual:120,backupHour:.2,redis:99,manticore:12}))
      .toMatchObject({H02:.2,pg:10,H05:null,H04:defaults.H04})
    expect(defaults).toMatchObject({redis:null,manticore:null,A07:null,F01:null,C04:null,F06:null,F03:null})
  })

  it('原浏览器的手填金额优先，逐项恢复只恢复该项联动', () => {
    const saved=safeEdits({B01:0,B07:.9,jd:.12,pg:0,redis:14,H05:0,H02:.88,ossDay:.1,C09:.02,C06:.25})
    const p=resolve(saved)
    expect(p).toMatchObject(saved)
    change(saved,'jd',.8)
    expect(resolve(saved).B07).toBe(.9)
    delete saved.B07
    expect(resolve(saved).B07).toBe(.8)
    expect(resolve(saved).C09).toBe(.02)
    expect(resolve(saved).F08).toBeCloseTo(.00018525,12)
    expect(defaults.B07).toBe(.1)
    expect(samples.bill.amount).toBe(29.31810876)
    expect(samples.scenes).toHaveLength(144)
  })
})

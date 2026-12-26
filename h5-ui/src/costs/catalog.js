import { catalog, rates, defaults, data, model, ragFee, recording, primary, routeCost, gearFee, asrQuote } from './pricing.js'
import { $, all, esc, money, grid, editor, links, price, csv, priced, hasEdit, isChanged, related } from './editor.js'

import { checks } from './checks.js'

const quant=new Map()
const examples={
  hit:1,miss:1,out:1,A08:1,docPage:24,C06:.01,rerank:.01,G01:1000,E06:57,
  cu:720,dbStorage:10,H01:10,ossNet:10,ossDay:10,ossNight:10,ossPack:1,
  B02:1,A01:10,C02:1,txPack:4,
}
const countFor = id => quant.get(id)??examples[id]??1
const totalFor = id => {
  if (price[id]==null || countFor(id)==='')return null
  return countFor(id)*price[id]
}
const srcByID=new Map(data.items.filter(v=>primary(v.id)===v.id).map(v=>[v.id,v.rate]))
const sourceOf = r => r.source || srcByID.get(r.id)
function examplesAtCurrentPrices() {
  const p=price
  const tokenizer=peak=>money(model(p,{miss:4939,output:1220},peak))
  const unit=market=>gearFee(p,2,market).map(n=>money(n,4)).join('–')
  const normal=asrQuote(p,1,60)
  const sample={miss:640000,hit:640000,output:40000}
  return {
    对话:'第 5 轮示例，空闲 '+tokenizer(false)+'，高峰 '+tokenizer(true)+'。',
    转写:'每分钟 '+money(p.B02/60)+'。正常吞吐 1 小时算力估计 '+money(normal.lo)+' / '+money(normal.hi)+'。主力 GPU 满载千分钟 '+unit(0)+' / '+unit(1)+'。',
    纲要:'1 小时录音加一份新纲要，暂定 '+money(recording(p))+'。',
    文档:'24 页满载 '+money(p.docPage*24)+'，50% 吞吐 '+money(p.docPage*48)+'。',
    创作:'IP 人设一次成稿 / 分步 '+money(p.ipOne)+' / '+money(p.ipFull)+'，获客引流 '+money(p.marketOne)+' / '+money(p.marketFull)+'。',
    向量:'正文 1 万 Token 约 '+money(p.C06/100)+'。',
    检索:'查询 100 Token、重排 1 万 Token 约 '+money(ragFee(p))+'。',
    联网:'独立搜索 1 次、读取 3 页共 '+money(p.A05+3*p.A06)+'。',
    短信:'发出 1,000 条共 '+money(p.G01*1000)+'。',
    生图:'按当前单价出 57 张 '+money(p.E06*57)+'。',
    定位:'输入缓存命中 50% 时，空闲 '+money(model(p,sample))+'，高峰 '+money(model(p,sample,true))+'。',
    存储:'旧资源包用满折合 '+money(p.ossPack/2048)+' / GB·月。',
    链接:'抖音详情加 10 分钟转写和一份纲要，JustOneAPI '+money(routeCost(p,['jd'])+recording(p,10))+'，TikHub '+money(routeCost(p,['td'])+recording(p,10))+'。',
    数据:'计算 720 CU·小时 '+money(p.cu*720)+'，存储 10 GB 一个月另计 '+money(p.dbStorage*10)+'。',
    听写:'实时听写 180 秒 '+money(p.A08/20)+'。录音文件包单独核算，满用折合 '+money(p.txPack/60)+' / 小时。',
    图谱:'按当前汇率，标准档每百万输入 '+money(p.jev*p.fx)+'，优惠档 '+money(p.jevPromo*p.fx)+'。',
  }
}
export const rateExample = key => examplesAtCurrentPrices()[key] || ''

export function costControls(item) {
  const ids=related(item), id=primary(item.id), first=item.id==='A03'?ids.slice(0,4):[id]
  const additional=ids.filter(k=>!first.includes(k))
  const r=data.rates[item.rate]
  return `<div class="itemRates"><h3>${item.id==='A03'?'创作暂定成本':esc(rates[id].label)+' · 当前单价'}</h3>
    ${grid(first)}<p data-example="${item.rate}">${esc(rateExample(item.rate))}</p>
    ${additional.length?`<details class="related"><summary>其他相关单价 · ${additional.length} 项</summary>${grid(additional)}</details>`:''}</div>
    <h3>${esc(r.name)}</h3><p>${esc(r.detail)}</p>${links([item.ref,...r.links])}`
}
const hint = id => {
  if(checks[id])return checks[id].label
  if (id==='docPage'||id.startsWith('scene'))return '可单独改价，恢复后跟随机时价'
  if (id==='B02')return '同时用于录音、纲要组合和链接'
  if (id==='C02')return '只对新生成的纲要计一次'
  if (id==='H03')return '仅作本期分摊，非固定包月价'
  return ''
}

const rowFor = r => `<div class="unitRow" data-unit-row="${r.id}">
  <div><b>${esc(r.label)}</b><small>${esc((r.currency==='USD'?'美元':'元')+' / '+r.unit)}</small>
  ${checks[r.id]?`<button class="linkBtn auditRef" data-audit-link="${r.id}">${esc(hint(r.id))} →</button>`:hint(r.id)?`<small>${hint(r.id)}</small>`:''}</div>
  <div class="basePrice"><span class="mobileOnly">默认 </span>${priced(r.id,r.initial)}</div>
  ${editor(r.id,{unit:false})}
  <label class="quantity"><span class="mobileOnly">用量</span>
    <input type="number" min="0" max="1000000000000" step="any" inputmode="decimal" aria-label="${esc(r.label)}试算用量" value="${countFor(r.id)}" data-qty="${r.id}"></label>
  <div class="subtotal" data-subtotal="${r.id}"></div>
</div>`
function filterRows() {
  const term=$('#priceSearch').value.trim().toLowerCase(),active=$('#priceGroup').value
  let number=0
  for (const el of all('[data-unit-row]')) {
    const k=el.dataset.unitRow,r=rates[k]
    const match=!term||[r.id,r.label,r.group,r.unit,sourceOf(r),r.currency].join(' ').toLowerCase().includes(term)
    el.hidden=(!match||active&&active!==r.group||$('#changedOnly').checked&&!hasEdit(k))
    if(!el.hidden)number++
  }
  for (const section of all('[data-price-section]'))section.hidden=!section.querySelector('[data-unit-row]:not([hidden])')
  $('#rateCount').textContent=number+' / '+catalog.length+' 项'
  $('#noRate').hidden=number>0
}
export function focusPrices(changed,id) {
  $('#changedOnly').checked=changed
  $('#priceSearch').value=''
  $('#priceGroup').value=''
  filterRows()
  if (id && rates[id]) {
    const input=$('#priceRows [data-price="'+id+'"]')
    input.scrollIntoView({block:'center'});input.focus({preventScroll:true})
  }
}
export function updateCatalog() {
  for (const el of all('[data-subtotal]')) {
    const id=el.dataset.subtotal, value=totalFor(id)
    const html=value==null?'—':priced(id,value)+(rates[id].currency==='USD'?`<small>约 ${money(value*price.fx)}</small>`:'')
    if (el.innerHTML!==html) el.innerHTML=html
  }
  const examples=examplesAtCurrentPrices()
  for (const el of all('[data-example]'))el.textContent=examples[el.dataset.example]||''
  if ($('#changedOnly').checked)filterRows()
}
export function setupCatalog() {
  const groups=[...new Set(catalog.map(r=>r.group))]
  $('#priceGroup').innerHTML='<option value="">全部单价</option>'+groups.map(g=>'<option>'+esc(g)+'</option>').join('')
  $('#priceRows').innerHTML=groups.map(g=>`<section data-price-section="${g}">
    <h3 class="group">${esc(g)}</h3><div class="unitRow unitHead"><span>项目与单位</span><span>默认单价</span>
    <span>当前单价 · 可改</span><span>试算用量</span><span>当前金额</span></div>
    ${catalog.filter(r=>r.group===g).map(rowFor).join('')}</section>`).join('')+
    '<p id="noRate" class="notice" hidden>没有匹配的单价。<button data-price-link="" class="linkBtn">查看全部单价</button></p>'
  $('#priceRows').oninput=e=>{
    const el=e.target,id=el.dataset.qty
    if (!id)return
    quant.set(id,el.value!==''&&el.validity.valid?el.valueAsNumber:'')
    updateCatalog()
  }
  $('#priceSearch').oninput=$('#priceGroup').onchange=$('#changedOnly').onchange=filterRows
  $('#exportRates').onclick=()=>csv('花火App单价与试算',[
    ['分组','编号','名称','币种','单位','默认单价','当前单价','状态','试算用量','当前金额','人民币折算','依据'],
    ...catalog.map(r=>{
      const k=r.id,value=totalFor(k)
      return [r.group,k,r.label,r.currency,r.unit,defaults[k],price[k],hasEdit(k)?'已修改':isChanged(k)?'自动联动':'默认',
        countFor(k),value,value==null?null:value*(r.currency==='USD'?price.fx:1),
        checks[k]?[checks[k].label, checks[k].method, checks[k].limit].join(' '):data.rates[sourceOf(r)]?.detail]
    }),
  ])
  $('#evidence').innerHTML=`<div class="sheet"><h2>一笔费用只归到一个任务</h2>
    <p>提问、分派智能体、查资产、联网和写摘要，可能围绕同一次用户操作发生。按原始请求去重，避免预算和组成费用相加。公共采集、常驻服务器和存储按月分摊。</p>
    <p>默认值来自内部预算、报价、账单和场景折算。手填值优先，恢复默认后重新跟随底价。<button class="linkBtn" data-audit-link="">查看 20 项核对 →</button></p>
    ${links(['spec2','asset','spec','logs'])}</div><div class="rategrid">${
    Object.entries(data.rates).map(([key,r])=>{
      const ids=catalog.filter(r=>sourceOf(r)===key).map(r=>r.id)
      return `<article class="rate"><h3>${esc(r.name)}</h3><p>${esc(r.detail)}</p>
        <p class="mark" data-example="${key}"></p>
        ${ids.length?`<button class="linkBtn" data-price-link="${ids[0]}">查看并修改单价 ↑</button>`:''}<div>${links(r.links)}</div></article>`
    }).join('')}</div>`
  filterRows();updateCatalog()
}

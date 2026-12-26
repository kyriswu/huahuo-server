import { rates, defaults, data } from './pricing.js'
import { batches, checks, referenceIds } from './checks.js'
import { $, all, esc, money, exact, price, csv, editor, grid, links, hasEdit } from './editor.js'

const keys = batches.flatMap(([,ids])=>ids)
const stamp = '2026-12-26'
const amount = n => money(n, n>0 && n<.001 ? 10 : 8)
const example = (id,i,p) => checks[id].scenarios[i][1](p)
const sourcePages = {
  F07:['JevModel 套餐','https://jevmodel.org/pricing/'],
  H02:['OSS 流量计费','https://help.aliyun.com/zh/oss/traffic-fees/'],
}
const refs = id => [...checks[id].refs.map(k=>data.refs[k][1]||data.refs[k][0]),sourcePages[id]?.[1]].filter(Boolean).join('、')
const perTenThousand = id => price[id]>0&&price[id]<.01?'每万'+rates[id].unit+'约 '+money(price[id]*10000,4):''
const evidence = id => {
  const c=checks[id]
  return `<p>${esc(c.finding)}</p><p>${esc(c.method)}</p><p class="auditLimit">${esc(c.limit)}</p>`
}
function comparison(id) {
  const c=checks[id]
  return `<div class="auditGrid" role="table" aria-label="${esc(rates[id].label)}场景对照">
    <div class="auditLine" role="row"><span role="columnheader">范围与用量</span><span role="columnheader">默认折算</span><span role="columnheader">按现价复算</span></div>
    ${c.scenarios.map(([name],i)=>`<div class="auditLine" role="row">
      <span role="cell">${esc(name)}</span>
      <span role="cell">${amount(example(id,i,defaults))}</span>
      <b role="cell" data-check-price="${id}" data-case="${i}">${amount(example(id,i,price))}</b></div>`).join('')}
    </div>`
}
function basis(id) {
  const c=checks[id]
  return `<div class="auditBasis">${evidence(id)}${comparison(id)}
    <p class="muted">${c.auto?'第一行是联动参考。直接修改功能单价后，以手填为准。恢复默认即可重新联动。':'仅展示已核实的部分或分摊示例。完整单价仍可手填。'}</p>
    <div class="flex auditLinks">${links(c.refs)}
      ${sourcePages[id]?`<a href="${sourcePages[id][1]}" target="_blank" rel="noopener noreferrer">${sourcePages[id][0]} ↗</a>`:''}
    ${c.calc!=null?`<button class="linkBtn" data-calc="${c.calc}">去金额试算 →</button>`:''}</div></div>`
}
export function auditBadge(id) {
  const c=checks[id]
  if (!c)return ''
  return `<span class="auditBadge">${esc(c.kind)}</span><small>${esc(c.label)}</small>`
}
export function auditDetail(id) {
  if (!checks[id])return ''
  return `<div class="auditBox"><h3>12 月 26 日核对 · ${esc(checks[id].kind)}</h3>
    ${basis(id)}<button class="linkBtn" data-audit-link="${id}">查看本批核对与单价 →</button></div>`
}
function auditRow(id) {
  const c=checks[id]
  return `<article class="auditRow" data-audit-row="${id}">
    <div class="auditOverview">
      <div><h3>${id.length===3?`<span class="num">${id}</span>`:''}${esc(rates[id].label)}</h3>
        <span class="auditBadge">${esc(c.kind)}</span></div>
      <div class="auditCaption"><b>${esc(c.label)}</b><small>${esc(c.finding)}</small></div>
      <div class="auditEdit"><small>${esc(c.auto?'场景参考 · 可改':c.status+' · 可补填')}</small>${editor(id)}
        ${c.auto?`<small class="auditScale" data-scale="${id}">${perTenThousand(id)}</small>`:''}</div>
    </div>
    <details><summary>查看依据与 ${c.scenarios.length} 个场景</summary>
      ${basis(id)}
      ${c.keys.length?`<h4>相关单价 · 修改后自动重算</h4>${grid(c.keys)}`:''}
    </details></article>`
}
export function auditColumns(id) {
  const c=checks[id]
  if (!c)return Array(7).fill('')
  return [c.kind,c.label,c.auto?'场景参考':c.status,c.finding,c.method,c.limit,
    c.scenarios.map(([name],i)=>name+' '+amount(example(id,i,price))).join(' / ')]
}
export const auditHeaders = ['核对方式','适用场景','费用归属','核对结果','用量依据','未包含与待核项','按当前底价折算的场景（元）']
function download() {
  csv('花火成本清单-20项核对-'+stamp,[
    ['核对日期','批次','编号','功能','单位','默认单价（元）','当前单价（元）','当前来源',...auditHeaders,'所用底价','依据'],
    ...batches.flatMap(([title,ids])=>ids.map(id=>[
      stamp,title,id,rates[id].label,rates[id].unit,exact(defaults[id],12),exact(price[id],12),
      hasEdit(id)?'手填':checks[id].auto?'联动参考':'待核算',...auditColumns(id),
      checks[id].keys.map(k=>rates[k].label+' '+exact(price[k],12)+' '+rates[k].currency+'/'+rates[k].unit).join(' / '),refs(id),
    ])),
  ])
}
function filter(batch) {
  for(const el of all('[data-batch]'))el.setAttribute('aria-pressed',String(el.dataset.batch===batch))
  for(const el of all('[data-batch-list]'))el.hidden=!!batch&&batch!==el.dataset.batchList
}
export function focusAudit(id) {
  filter('')
  if(!Object.hasOwn(checks,id))return
  const row=$('[data-audit-row="'+id+'"]')
  row.querySelector('details').open=true
  row.querySelector('summary').focus({preventScroll:true})
  row.scrollIntoView({block:'start'})
}
export function refreshAudit() {
  for (const el of all('[data-scale]'))el.textContent=perTenThousand(el.dataset.scale)
  for (const el of all('[data-check-price]')) {
    const {checkPrice:id,case:i}=el.dataset
    el.textContent=amount(example(id,i,price))
  }
}
export function setupAudit() {
  $('#audit').innerHTML=`<div class="sheet auditIntro">
    <div class="flex sectionHead"><h2>20 项成本核对</h2><button class="outline" id="exportAudit">导出 20 项 ↓</button></div>
    <p>默认给出 ${referenceIds.length} 项场景参考价，另 ${keys.length-referenceIds.length} 项说明费用归属，单价待填。空白不代表免费，各项有重叠，请勿直接相加。</p>
    <p class="muted">本机实测耗时和任务次数，外部接口使用测试回包。按报价或既有账单折算，本轮没有新增付费调用。<button class="linkBtn" data-show-actual>查看原有模型实测 →</button></p>
    <div class="asrbar" id="batches"><button data-batch="" aria-pressed="true">全部 20</button>${batches.map(([label,ids],i)=>`<button data-batch="${i+1}" aria-pressed="false">${label} ${ids.length}</button>`).join('')}</div>
  </div>${batches.map(([title,ids],i)=>`<div class="panel auditGroup" data-batch-list="${i+1}">
     <h2 class="group">第 ${i+1} 批 · ${title} · ${ids.length} 项</h2>${ids.map(auditRow).join('')}</div>`).join('')}`
  $('#batches').onclick=e=>{if(e.target.dataset.batch!==undefined)filter(e.target.dataset.batch)}
  $('#exportAudit').onclick=download
}

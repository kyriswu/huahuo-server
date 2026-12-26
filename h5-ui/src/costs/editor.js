/* global document, localStorage, setTimeout, clearTimeout, Blob, URL */
import { data, rates, defaults, resolve, safeEdits, change, clean, primary, llmKeys, routes, agentRates } from './pricing.js'

import { checks } from './checks.js'

export const $ = selector => document.querySelector(selector)
export const all = selector => [...document.querySelectorAll(selector)]
export const esc = value => String(value??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const formats=new Map()
export function fmt(v,d=8,min=0) {
  if (!Number.isFinite(v)) return '—'
  const key=d+'-'+min
  if (!formats.has(key)) formats.set(key,new Intl.NumberFormat('zh-CN',{maximumFractionDigits:d,minimumFractionDigits:min}))
  return formats.get(key).format(v)
}
export const money = (v,d=8) => Number.isFinite(v)?'¥'+fmt(v,d,2):'—'
export const exact = (v,d=8) => Number.isFinite(v) ? String(Number(v.toFixed(d))) : ''
export const priced = (id,v) => v==null?'待核算':rates[id].currency==='USD'?'US$'+fmt(v,8,3):money(v,v>0&&v<.001?10:8)
export const links = ids => [...new Set(ids)].filter(k=>data.refs[k]).map(k=>{
  const [name,url]=data.refs[k]
  return url?`<a target="_blank" rel="noopener noreferrer" href="${esc(url)}">${esc(name)} ↗</a>`:`<span class="muted">${esc(name)}</span>`
}).join('　')
export const table = (columns,body) => `<div class="ascroll" tabindex="0"><table class="breakdown"><thead><tr>${columns.map(c=>`<th>${c}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`
export const row = cells => '<tr>'+cells.map(c=>'<td>'+c+'</td>').join('')+'</tr>'

const noteKey='huahuo-cost-20261224', priceKey='huahuo-cost-rates-v1'
let localOK=true, timer
function read(key) {
  try {
    const saved=JSON.parse(localStorage.getItem(key)||'{}')
    return saved && typeof saved==='object' && !Array.isArray(saved) ? saved : {}
  } catch { localOK=false; return {} }
}
export const notes=read(noteKey)
for (const item of data.items) {
  if (!notes[item.id] || typeof notes[item.id]!=='object' || Array.isArray(notes[item.id])) notes[item.id]={}
}
const twins=['D04','D05','D06']
const edits=safeEdits(read(priceKey))
for (const id of twins) {
  const old=clean(id,notes[id].twinCost)
  if (old!=null && !Object.hasOwn(edits,id)) edits[id]=old
}
export const price=resolve(edits)
export const hasEdit=id=>Object.hasOwn(edits,id)
export const isChanged=id=>hasEdit(id)||price[id]!==defaults[id]
export const modified=()=>Object.keys(edits)
export const routeKeys=routes.map(r=>r[0])
export const asrKeys=Object.keys(rates).filter(k=>/^(scene|gear)/.test(k))
const byType={
  '转写':['B02','txPack',...asrKeys], '纲要':['C02',...llmKeys],
  '听写':['A08','txStandard'], '文本':llmKeys, '对话':['A01',...llmKeys], '联网':['A05','A06'],
  '定位':['D02',...llmKeys], '创作':[...Object.values(agentRates).flat(),'D02',...llmKeys,'C06','rerank'],
  '链接':['B02','C02','fx',...routeKeys,'pod'], '平台':['fx',...routeKeys],
  '向量':['C06'], '检索':['C06','rerank',...llmKeys], '看图':llmKeys,
  '文档':['docHour','docPage'], '图谱':['jev','jevPromo','jevStarter','fx',...llmKeys],
  '数据':['H03','manticore','pg','redis','cu','dbStorage'], '存储':['H01','ossNet','ossPack','ossWrite','ossRead'],
  '流量':['H02','ossDay','ossNight','ossWrite','ossRead'], '算力':['H04'], '声纹':['B03','B04'],
  '基建':['H04','H05'], '合同':['G02','G03','G04'],
}
const special={B08:llmKeys,F05:['jevPromo','jev','fx'],C03:llmKeys,A04:['A05','A06'],E05:['B02'],H06:llmKeys}
export const related = item => [...new Set([primary(item.id),...(checks[item.id]?.keys||[]),...(byType[item.rate]||[]),...(special[item.id]||[])])]
export function toast(text) {
  const box=$('#toast')
  box.textContent=text; box.hidden=false
  clearTimeout(timer)
  timer=setTimeout(()=>{box.hidden=true},2600)
}
function showStatus() {
  const count=modified().length
  $('#saveState').textContent=localOK?(count?'已保存在当前浏览器':'当前使用默认单价'):'本地保存不可用，请导出留存'
  $('#saveState').classList.toggle('alert',!localOK)
  $('#changedPrices').textContent=count?'查看 '+count+' 项修改':''
  $('#changedPrices').hidden=!count
  $('#resetAll').disabled=count===0
}
function write(k,value) {
  try { localStorage.setItem(k,JSON.stringify(value)) }
  catch { localOK=false }
  showStatus()
}
export function saveNotes(){write(noteKey,notes)}
function priceNote(id) {
  if (id==='docPage' || id.startsWith('scene') || checks[id]?.auto) {
    if (!hasEdit(id)) return checks[id]?.auto?'按场景联动':'跟随机时价'
    const automatic={...edits}
    delete automatic[id]
    return '联动价 '+priced(id,resolve(automatic)[id])
  }
  if (hasEdit(id)) return '默认 '+priced(id,defaults[id])
  return ''
}
export function editor(id,opts={}) {
  const entry=rates[id],label=opts.label||entry.label,changed=hasEdit(id)
  const description=opts.unit===false?'':`<small> / ${esc(entry.unit)}</small>`
  return `<div class="rateField${changed?' edited':''}" data-field="${id}">
    ${opts.title?`<span class="editLabel">${esc(label)}</span>`:''}
    <div class="numberLine"><label class="numberBox"><span>${entry.currency==='USD'?'$':'¥'}</span>
      <input type="number" aria-label="${esc(label)}单价" inputmode="decimal" min="0" max="1000000000000" step="any" placeholder="待填"
        value="${exact(price[id],12)}" data-price="${id}" ${twins.includes(id)?`data-fee="${id}"`:''} ${defaults[id]===null?'':'required'}></label>${description}</div>
    <div class="editState"><small data-explain>${priceNote(id)}</small>
      <button type="button" class="undo" data-reset-price="${id}" aria-label="${esc(label)}恢复默认" ${changed?'':'hidden'}>恢复默认</button></div>
  </div>`
}
export const grid = ids => '<div class="editGrid">'+[...new Set(ids)].map(id=>editor(id,{title:true})).join('')+'</div>'
export const controlPanel = (ids,title='相关单价',open=false) => ids.length?
  `<details class="related" ${open?'open':''}><summary>${esc(title)} · ${ids.length} 项</summary>${grid(ids)}</details>`:''
function syncInputs(source) {
  for (const el of all('[data-field]')) {
    const id=el.dataset.field, input=el.querySelector('input')
    const value=exact(price[id],12)
    if (input!==source && input.value!==value) input.value=value
    el.classList.toggle('edited',hasEdit(id))
    input.removeAttribute('aria-invalid')
    const explain=el.querySelector('[data-explain]'),valueText=priceNote(id)
    if(explain.textContent!==valueText)explain.textContent=valueText
    el.querySelector('.undo').hidden=!hasEdit(id)
  }
  showStatus()
}
export function bindPrices(refresh,goToRates) {
  function commit(source) {
    Object.assign(price,resolve(edits))
    for (const id of twins) notes[id].twinCost=price[id]===null?'':String(price[id])
    write(priceKey,edits); saveNotes()
    syncInputs(source)
    refresh()
  }
  showStatus()
  document.addEventListener('input',event=>{
    const input=event.target,id=input.dataset.price
    if(!id)return
    if (!input.validity.valid || !change(edits,id,input.value)) {
      input.setAttribute('aria-invalid','true')
      input.closest('[data-field]').querySelector('[data-explain]').textContent='请输入非负金额，暂未修改'
      return
    }
    commit(input)
  })
  document.addEventListener('focusout',e=>{
    const input=e.target
    if (input.dataset.price && input.getAttribute('aria-invalid')==='true') {
      input.value=exact(price[input.dataset.price],12)
      input.removeAttribute('aria-invalid')
      input.closest('[data-field]').querySelector('[data-explain]').textContent=priceNote(input.dataset.price)
      toast('金额无效，已保留上次有效单价')
    }
  })
  document.addEventListener('click',e=>{
    const button=e.target.closest('[data-reset-price]')
    if (!button) return
    const id=button.dataset.resetPrice
    delete edits[id]
    commit()
    if(button.isConnected)button.closest('[data-field]').querySelector('input').focus({preventScroll:true})
    toast(rates[id].label+'已恢复默认')
  })
  $('#allPrices').onclick=()=>goToRates(false)
  $('#changedPrices').onclick=()=>goToRates(true)
  const modal=$('#resetDialog')
  $('#resetAll').onclick=()=>{
    $('#resetSummary').textContent='将撤销 '+modified().length+' 项手动修改，相关金额会重新计算。'
    modal.showModal()
  }
  $('#cancelReset').onclick=()=>modal.close()
  $('#confirmReset').onclick=()=>{
    for (const id of modified()) delete edits[id]
    modal.close();commit()
    toast('已恢复全部默认单价')
  }
}
export function csv(filename, rows) {
  const text=rows.map(line=>line.map(value=>{
    const s=String(value??'')
    return '"'+(/^\s*[=+\-@]/.test(s)&&typeof value!=='number'?"'":"")+s.replaceAll('"','""')+'"'
  }).join(',')).join('\r\n')
  const link=document.createElement('a')
  link.href=URL.createObjectURL(new Blob(['\ufeff',text],{type:'text/csv;charset=utf-8'}))
  link.download=filename+'.csv'
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),3000)
}

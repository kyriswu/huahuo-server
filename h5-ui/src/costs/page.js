/* global document, window, location, history */
import { data, samples, rates, defaults, scenes, primary, model, reprice, recording, routeCost } from './pricing.js'
import { $, all, esc, notes, saveNotes, links, csv, editor, bindPrices, price, money, priced, isChanged, related } from './editor.js'
import { setupCatalog, focusPrices, updateCatalog, costControls } from './catalog.js'
import { setupSamples, updateSamples, representative, condition, oneResult, resultBadge, showFeatureSamples } from './experiment.js'
import { renderAgents } from './agents.js'
import { calculator, presetKeys, refreshCalculator, setupCalculator } from './calculator.js'

import { auditBadge, auditDetail, auditHeaders, auditColumns, setupAudit, refreshAudit, focusAudit } from './audit.js'
import { checks } from './checks.js'

const {items,groups}=data
const byID=Object.fromEntries(items.map(item=>[item.id,item]))
const box=$('#item')
let group='',visible=[],selected='',active='list',calcKey=-1
const tiles=[
  ['A01','普通 AI 对话','每轮，含后台摘要','plain',0],
  ['B02','语音转写','每小时，按音频时长','',1],
  ['C02','智能纲要','每份，一小时录音','first60',4],
]
$('#summaryCards').innerHTML=tiles.map(([id,name,tip,s,k])=>`
  <div class="metric">
    <button data-calc="${k}" class="metricLink"><span>${name}</span><span>↗</span></button>
    <small>${tip}</small>
    <div class="metricEditor"><span>暂定</span>${editor(id,{unit:false})}</div>
    <div class="metricActual">${s?`<button data-observe="${id}">实测均值 <b>${money(scenes[s].avg,6)}</b></button>`:'<span>本机已转写，云成本待核</span>'}</div>
  </div>`).join('')+
  `<div class="metric totalCard">
    <button class="metricLink" data-calc="5">转写 ＋ 一份纲要 <span>↗</span></button>
    <small>一小时录音 · 暂定合计</small>
    <strong id="audioTotal"></strong>
    <div class="metricActual"><button data-observe="C02">转写预算 ＋ 实测纲要 <b id="audioMix"></b></button></div>
  </div>`
function totals() {
  $('#audioTotal').textContent=money(recording(price))
  $('#audioMix').textContent=money(price.B02+scenes.first60.avg,6)
  const base=recording(price,10)
  const usage={miss:640000,hit:640000,output:40000}
  const examples=[
    [6,'深度定位 · 模型估算',money(model(price,usage),5)+' / '+money(model(price,usage,true),5),'20 轮，空闲 / 高峰'],
    [2,'24 页混合 PDF',money(price.docPage*24,6),'Docling 满载解析'],
    [7,'10 分钟抖音导入',money(base+price.jd)+' / '+money(base+routeCost(price,['td'])),'直取详情，含转写和纲要'],
    [8,'每 GB 云空间',money(price.H01),'同城冗余，30 天参考价'],
    [9,'向量化 1 万 Token',money(price.C06/100),'正文模型费'],
    [10,'数据库和检索服务','按月分摊','按实际归属月费计算'],
  ]
  $('#examples').innerHTML=examples.map(([k,name,sum,note])=>`<button data-calc="${k}"><span>${name} ↗</span><b>${sum}</b><small>${note}</small></button>`).join('')
}
const kind = item => {
  if(item.id==='A03')return '多种预算'
  if(checks[item.id]?.auto)return '场景参考'
  const k=primary(item.id)
  if (['常用预算','其他功能预算'].includes(rates[k].group))return '暂定'
  if(item.id==='H03')return '本期账单'
  if(item.id==='E06')return '历史参考'
  return '参考单价'
}
function renderList(){
  const n=items.filter(i=>notes[i.id].done).length
  $('#count').textContent=n+' / '+items.length
  $('#fill').style.width=(100*n/items.length)+'%'
  const term=$('#search').value.trim().toLowerCase()
  const pool=items.filter(i=>(!$('#pending').checked||!notes[i.id].done)&&
    (!$('#mode').value||i.mode===$('#mode').value)&&(!$('#status').value||i.status===$('#status').value)&&
    (!term||[...Object.values(i),groups[i.group],data.rates[i.rate].name,notes[i.id].text,
      rates[primary(i.id)].label,samples.features[i.id].why,checks[i.id]?.finding,checks[i.id]?.label].join(' ').toLowerCase().includes(term)))
  visible=pool.filter(i=>!group||i.group===group)
  $('#shown').textContent=visible.length+' 个环节'
  $('#side').innerHTML=[['','全部环节'],...Object.entries(groups)].map(([g,title])=>
    `<button data-group="${g}" aria-pressed="${group===g}"><span>${g||'＋'}</span>${title}<span class="push">${pool.filter(x=>!g||x.group===g).length}</span></button>`
  ).join('')+'<p class="hint">点功能看详细用量、相关单价和依据。<br>绿色输入框可编辑，蓝色金额为实测原值。<br>已有预算和底层供应商费用分别核算。</p>'
  let html='<div class="labelrow"><span>功能与消耗</span><span>暂定 / 参考单价</span><span>实测原值 / 核对依据</span><span></span></div>',last=''
  for(const item of visible) {
    const {id,name,work,mode,status}=item, note=notes[id],key=primary(id)
    if(item.group!==last){last=item.group;html+=`<h2 class="group">${last} ${groups[last]}</h2>`}
    const cost=id==='A03'?'<button data-row="A03" class="linkBtn">分任务修改 →</button>':editor(key,{label:name})
    html+=`<article class="entry" data-item="${id}">
      <button class="itemName" data-row="${id}"><b><span class="num">${id}</span>${name}</b>
        <span class="work">${work}</span>
        <span class="meta">${mode} · ${status} · ${item.rate}${note.text?' · 有备注':''}${note.done?' <span class="mark">✓ 已核对</span>':''}</span>
      </button>
      <div class="itemCost"><small>${kind(item)}</small>${cost}</div>
      <button class="itemResult" data-row="${id}"><span class="mobileOnly">${checks[id]?"核对":"实测"}</span>${auditBadge(id)||resultBadge(id)}</button>
      <button class="arrow" data-row="${id}" aria-label="查看${name}">›</button>
    </article>`
  }
  $('#rows').innerHTML=visible.length?html:'<div class="body">没有符合条件的环节。 <button class="outline" id="clear">清空筛选</button></div>'
}

function detail(id) {
  selected=id
  const i=byID[id],j=visible.indexOf(i),note=notes[id]
  const status={代码:'代码可查，未核生产账单',需求:'需求或规划，未确认上线',条件:'启用情况或供应商待查'}
  box.innerHTML=`<div class="dhead flex"><h2 id="dtitle"><span class="num">${id}</span>${i.name}</h2>
    <button class="close push" aria-label="关闭" data-close>×</button></div>
    <div class="body"><p class="muted">${groups[i.group]} / ${i.mode} · ${status[i.status]}</p>
      <h3>记录单位 · ${i.unit}</h3><p>${i.work}。</p>${auditDetail(id)}${oneResult(id)}
      ${costControls(i)}
      <h3 class="blockTitle">核对要点</h3><p>${esc(i.detail)}</p>
      <label><b>核对备注</b><textarea rows="2" placeholder="记录实际用量、账单或待确认的问题">${esc(note.text)}</textarea></label>
      <p class="hint">仅保存在当前浏览器，请勿填写账号密钥。</p></div>
    <div class="actions">
      <button class="outline" data-next="-1" ${j<=0?'disabled':''}>上一项</button>
      <button class="outline" data-next="1" ${j<0||j>=visible.length-1?'disabled':''}>下一项</button>
      <button class="primary push" data-done>${note.done?'撤销核对':'已核对，继续'}</button>
    </div>`
  if(!box.open)box.showModal()
  box.scrollTop=0
  box.querySelector('textarea').oninput=e=>{note.text=e.target.value;saveNotes()}
}
box.onclose=()=>{
  renderList()
  if(active==='list')$('#rows [data-row="'+selected+'"]')?.focus({preventScroll:true})
}
const twins=items.filter(i=>['D04','D05','D06'].includes(i.id))
$('#twinInputs').innerHTML=twins.map(i=>`<div class="twinLine">
  <h3><span class="num">${i.id}</span>${i.rate}</h3>
  <div><p>${i.work}。</p><p class="muted">${i.detail}</p></div>${editor(i.id)}</div>`).join('')
$('#twinEvidence').innerHTML=links(['twinsave','twinapi','twinclient','userstyle'])
function twinStatus(){
  const n=twins.filter(i=>price[i.id]!=null).length
  $('#twinState').textContent='已填 '+n+' / 3 项 · '+(n===3?'按当前填写的成本核对':'未填项不作零元计算')
}
function refresh(){
  totals();twinStatus();updateCatalog();refreshAudit()
  if (active==='agents')renderAgents()
  if (active==='calc')refreshCalculator()
  if (active==='actual')updateSamples()
}
function go(section,number,writeHash=true) {
  if (box.open)box.close()
  active=section
  for(const el of all('[data-tab]')){
    const picked=el.dataset.tab===section
    el.setAttribute('aria-selected',String(picked))
    $('#'+el.dataset.tab).hidden=!picked
    if(picked)el.scrollIntoView({block:'nearest',inline:'nearest'})
  }
  if(section==='calc'){
    const j=number??Math.max(0,calcKey)
    if(j!==calcKey){calcKey=j;calculator(j)}else refreshCalculator()
  }
  if(section==='actual')updateSamples()
  if(section==='agents')renderAgents()
  if(section==='price')updateCatalog()
  const hash='#'+(section==='calc'?presetKeys[calcKey]:section)
  if(writeHash && hash!==location.hash)history.pushState(null,'',hash)
  window.scrollTo(0,0)
}
function navigate(){
  const key=location.hash.slice(1),j=presetKeys.indexOf(key)
  if(j>=0)go('calc',j,false)
  else go(all('[data-tab]').some(el=>el.dataset.tab===key)?key:'list',undefined,false)
}
function download(){
  csv('花火App持续成本核对',[
    ['序号','分组','功能','触发','依据','消耗','单位','核算项目','当前单价与参考','价格条件','核对说明','核对状态','备注','来源','单价依据',
      '金额类型','计价单位','币种','默认单价','当前单价','已修改或联动','实测原值（元）','实测范围','有金额样本','实测依据','按现价复算（元）','本入口测试合计（元）',...auditHeaders],
    ...items.map(i=>{
      const note=notes[i.id],r=data.rates[i.rate],s=representative(i.id),f=samples.features[i.id]
      const id=i.id==='A03'?null:primary(i.id)
      const fields=related(i).map(k=>rates[k].label+' '+priced(k,price[k])+' / '+rates[k].unit)
      return [i.id,groups[i.group],i.name,i.mode,i.status,i.work,i.unit,i.rate,fields.join('，'),r.detail,i.detail,
        note.done?'已核对':'待核对',note.text,data.refs[i.ref][1]||data.refs[i.ref][0],r.links.map(k=>data.refs[k][1]||data.refs[k][0]).join(' '),
        kind(i),rates[id]?.unit,rates[id]?.currency,defaults[id],price[id],related(i).some(isChanged)?'是':'否',s?.avg,condition(i.id),s?.known,f.evidence,
        s?reprice(price,s):null,f.total,...auditColumns(i.id)]
    }),
  ])
}
document.addEventListener('click',event=>{
  const button=event.target.closest('button')
  if (!button)return
  const d=button.dataset
  if (d.tab)go(d.tab)
  if ('auditLink'in d){go('audit');focusAudit(d.auditLink)}
  if ('showActual'in d)go('actual')
  if ('calc'in d)go('calc',Number(d.calc))
  if ('observe'in d){go('actual');showFeatureSamples(d.observe)}
  if ('priceLink'in d){go('price');focusPrices(false,d.priceLink)}
  if ('group'in d){group=d.group;renderList()}
  if (d.row)detail(d.row)
  if ('close'in d)box.close()
  if ('next'in d){const next=visible[visible.indexOf(byID[selected])+Number(d.next)];if(next)detail(next.id)}
  if ('done'in d){
    const pos=visible.indexOf(byID[selected]),n=notes[selected]
    n.done=!n.done;saveNotes()
    const next=n.done?visible.slice(pos+1).find(i=>!notes[i.id].done):null
    renderList()
    if(next)detail(next.id);else box.close()
  }
  if(button.id==='clear'){group='';$('#search').value=$('#mode').value=$('#status').value='';$('#pending').checked=false;renderList()}
})
$('#export').onclick=download
$('#list .opt').oninput=renderList
setupCatalog()
setupAudit()
setupSamples()
setupCalculator()
bindPrices(refresh,changed=>{go('price');focusPrices(changed)})
renderList();totals();twinStatus();navigate()
window.addEventListener('hashchange',navigate)

const topButton=$('#toTop')
topButton.onclick=()=>{window.scrollTo(0,0);$('[data-tab][aria-selected=true]').focus({preventScroll:true})}
window.addEventListener('scroll',()=>{topButton.hidden=window.scrollY<650},{passive:true})

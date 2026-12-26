import { data, samples, scenes, reprice, rates } from './pricing.js'
import { $, esc, fmt, money, price, table, row, csv, controlPanel, editor, all } from './editor.js'

const budgetBySample={
  plain:'A01',summary:'A02',search:'A05',fetch:'A06',rag:'A04',
  ipone:'ipOne',ipfull:'ipFull',marketingone:'marketOne',marketingfull:'marketFull',
  vlog:'vlog',source:'sources',refine:'refine',video:'video',videoOK:'video',videoRetry:'video',styleApply:'styleUse',
  first60:'C02','C02-60':'C02',switch:'C02','C01-60':'C01','C05-60':'C05',
  deep:'D02',deepOne:'deepStart',style1:'D03',basic:'D01',business:'D01',nobiz:'D01',
}
function budgetKey(s) {
  if (budgetBySample[s.key]) return budgetBySample[s.key]
  if (s.feature==='E01' && s.section!=='分段对照')return 'E01'
  if (s.key==='switch-long'||s.key==='switch-short')return 'C02'
  if (s.key.startsWith('outline'))return 'C02'
  if (/^C0[125]-/.test(s.key)) return s.feature
  if (['A01','A04','E04','B06','C08','D02','E05','H06'].includes(s.feature))return s.feature
  if (s.feature==='E03' && s.unit==='轮')return 'E03'
  if (s.feature==='E02' && s.key==='write')return 'E02'
  return null
}

const highlights={A03:'ipone',B06:'pic2',C08:'C08-graph2',E03:'propspec',E04:'fission3',E05:'E05-frames3'}
const labels={A03:'IP 人设一次成稿',B06:'1,200 × 1,600 解读',C08:'3 条模拟候选',
  E03:'道具设计',E04:'生成 3 条内容',E05:'试验 · 3 帧',A04:'模拟检索后回答',B08:'1.2 万字附件首轮',
  A01:'不调工具的短问答',C02:'1 小时首次生成',C05:'1 小时录音',C03:'1 小时换模板',
  C01:'1 小时录音',D03:'首次建立并授权',E02:'初稿加续写两轮',D01:'提示词草案',H06:'主动复测'}
export const representative=id=>scenes[highlights[id]||samples.features[id].scene]
export const condition=id=>labels[id]||samples.features[id].unit
const resultType=id=>samples.features[id].evidence
const local={
  B02:'3 段一小时录音', B03:'2 条合成声纹',B04:'双人录音',B05:samples.files.length+' 份材料',
  B07:'20 组导入路径',H01:'仅测文件大小',H02:'仅测原件大小',
}
export function resultBadge(id) {
  const s=representative(id)
  return s?`<span class="measureValue">${money(s.avg,6)}</span><small>${esc(condition(id))} · ${s.known} ${s.known===1?'例':'样本'}</small>`
    :`<span class="emptyValue">${esc(resultType(id))}</span><small>${esc(local[id]||'暂无单次实测金额')}</small>`
}
export function oneResult(id) {
  const f=samples.features[id],s=representative(id)
  const key=id
  return `<div class="actualBox"><div class="flex sectionHead"><h3>12 月 25 日实测记录</h3><span>${esc(f.evidence)}</span></div>
    ${s?`<p><b class="measureValue">${money(s.avg)}</b> ${esc(condition(id))} · ${s.known} 个样本</p>`:''}
    <p>${esc(f.why)}</p>
    ${f.tasks?`<p>整个入口测试了 ${f.tasks} 次，发出 ${f.calls} 笔请求，共 ${money(f.total)}。包括不同用量的尝试。</p>`:''}
    <button class="linkBtn" data-observe="${key}">查看${samples.scenes.some(q=>q.feature===key)?'相关场景':'实测范围'} →</button>
  </div>`
}

function renderObservations() {
  const h=samples.audio.filter(q=>q.minutes===60)
  const bill=samples.bill
  const expense=Object.entries(samples.features).filter(([,f])=>f.tasks).sort((a,b)=>b[1].total-a[1].total)
  $('#observations').innerHTML=`<h2>录音与文件处理</h2>
    <p>本机跑完 6 段转写，其中 3 段各一小时。只把下表中模型出具用量的步骤计入本次实测。云端转写仍采用预算，未单独实测云端调度费用。</p>
    ${table(['一小时录音','字数','本机耗时','索引切片','标题','首份纲要','深度洞察'],
      h.map(q=>row([esc(q.name),fmt(q.chars),fmt(q.process,1)+' 秒',q.chunks,money(q.C01),money(q.C02),money(q.C05)])).join(''))}
    <p>每份逐字稿各测 5 次。首份均值 ${money(scenes.first60.avg,6)}，中位数 ${money(scenes.first60.p50,6)}。含同稿复测共 15 次，平均 ${money(scenes['C02-60'].avg,6)}。推理和缓存命中率会影响价格。</p>
    <details><summary>本机文档解析与声纹 · 无独立云端费用</summary>
      <p>使用合成声音，首次录入耗时 ${fmt(samples.voice.first,3)} 秒，重录 ${fmt(samples.voice.again,3)} 秒。下表记录本机文件处理，不能直接换算云实例金额。</p>
      ${table(['格式与解析方式','正文长度','索引分段','解析毫秒'],samples.files.map(f=>row([esc(f.format+' · '+f.source),fmt(f.chars),fmt(f.chunks),fmt(f.ms,2)])).join(''))}
    </details>
    <h2 class="blockTitle">费用按入口核对</h2>
    <p>${bill.tasks} 次操作，提交 ${bill.n} 笔请求。${bill.known} 笔有回执，官方实际计入 ${bill.count} 笔。缺回执的两笔都在润色，差额 ${money(bill.diff)} 只计入润色合计，不分给具体模板。</p>
    ${table(['入口','测试操作','请求数','官方费用归集'],expense.map(([id,f])=>row([esc(id+' '+data.items.find(i=>i.id===id).name),f.tasks,f.calls,money(f.total)])).join('')+row(['合计',bill.tasks,bill.n,money(bill.amount)]))}
    <p class="muted">只统计本次测试的模型与独立工具费。真实用户的用量分布、第三方合同、云服务器、向量库、存储和带宽需另核。数字孪生的三项费用没有对应实现和用量，继续留空。</p>`
}
const fieldNote=s=>[s.note, s.known<s.n?'均价仅计算费用完整的记录。':''].filter(Boolean).join(' ')
const sampleName=s=>s.feature+' '+s.name
function sampleRow(s){
  const key=budgetKey(s)
  const cell=key?editor(key,{unit:false,label:sampleName(s)+' · '+rates[key].label}):'—'
  return `<tr data-sample="${s.key}"><td><details><summary>${esc(sampleName(s))}</summary>
    <p>${esc(fieldNote(s))}</p>
    <p>计量单位 ${esc(s.unit)} · ${s.calls} 次请求</p>
    <p>费用完整的样本合计输入 ${fmt(s.hit+s.miss)} Token，命中 ${fmt(s.hit)}，输出 ${fmt(s.output)}。独立搜索 ${s.search} 次，抓取 ${s.fetch} 次。</p>
    ${key?`<p>对应预算按${esc(rates[key].unit)}计算。</p>`:''}</details></td>
    <td data-label="有金额 / 总数">${s.known} / ${s.n}</td><td data-label="暂定单价">${cell}</td><td data-label="实测均值" class="measureValue">${money(s.avg,6)}</td>
    <td data-label="按现价复算" data-repriced="${s.key}">${money(reprice(price,s),6)}</td><td data-label="实测中位数">${money(s.p50,6)}</td>
    <td data-label="实测范围">${s.known>1?money(s.low,6)+' – '+money(s.high,6):'—'}</td></tr>`
}
export function updateSamples(){
  for (const cell of all('[data-repriced]')) {
    const next=money(reprice(price,scenes[cell.dataset.repriced]),6)
    if (cell.textContent!==next)cell.textContent=next
  }
}
function findSamples(){
  const text=$('#sampleSearch').value.trim().toLowerCase(),section=$('#sampleGroup').value
  return samples.scenes.filter(s=>(!section||section===s.section)&&
    [sampleName(s),s.note,s.section,data.items.find(v=>v.id===s.feature)?.name].join(' ').toLowerCase().includes(text))
}
export function displaySamples() {
  const list=findSamples()
  $('#sampleCount').textContent=list.length+' 个场景'
  $('#sampleRows').innerHTML=list.length?table(['场景与范围','有金额 / 总数','暂定单价','实测均值','按现价复算','实测中位数','实测范围'],list.map(sampleRow).join('')):
    '<p class="notice">没有匹配的场景。<button class="linkBtn" data-observe="">清空筛选</button></p>'
}
export function showFeatureSamples(id) {
  const exists=samples.scenes.some(s=>s.feature===id)
  $('#sampleSearch').value=exists?id:''
  $('#sampleGroup').value=''
  displaySamples()
  if (!exists&&id)$('#observations').scrollIntoView({block:'start'})
}
export function setupSamples() {
  const {bill}=samples
  $('#experiment').innerHTML=`<p>${samples.day} 用合成材料调用真实模型，按独立项目官方导出核对。相同请求可能出现在多个场景中，请勿把各行相加。</p>
    <button class="linkBtn" data-audit-link="">12 月 26 日补充的流程和账单，见 20 项核对 →</button>
    <div class="factRow">
      <div>测试总额<b>${money(bill.amount,2)}</b><small>原值 ${money(bill.amount)}</small></div>
      <div>模型请求<b>${fmt(bill.models)}</b><small>独立联网另 ${bill.search+bill.fetch} 笔</small></div>
      <div>首份纲要 · 1 小时<b>${money(scenes.first60.avg,4)}</b><small>3 份新录音，未命中缓存</small></div>
      <div>万字润色 · 首试通过<b>${scenes.polish10000.usable} / 11</b><small>手动分段后 8 / 11 两段都通过</small></div>
    </div>
    <p class="notice">“实测均值”始终按原始回执显示。“按现价复算”只替换费率，保留每次实际消耗的 Token 和联网次数。点开场景可看用量。暂定单价可以直接改，同一功能共用一份预算。未定价可留空，计量方式不同的项目用横线标出。</p>
    ${controlPanel(['hitPeak','missPeak','outPeak','A05','A06'],'试调本轮用到的高峰费率')}`
  $('#sampleGroup').innerHTML='<option value="">全部实测场景</option>'+[...new Set(samples.scenes.map(s=>s.section))].map(label=>`<option>${esc(label)}</option>`).join('')
  $('#sampleSearch').oninput=$('#sampleGroup').onchange=displaySamples
  $('#exportSamples').onclick=()=>csv('花火App实测成本对照',[
    ['日期','功能','分组','场景','单位','单价单位','暂定单价（元）','原始实测均值（元）','按现价复算（元）','实测中位数','最低','最高','有金额样本','样本总数','说明'],
    ...samples.scenes.map(s=>{const id=budgetKey(s)
      return [samples.day,s.feature,s.section,s.name,s.unit,rates[id]?.unit,price[id],s.avg,reprice(price,s),s.p50,s.low,s.high,s.known,s.n,fieldNote(s)]}),
  ])
  renderObservations()
  displaySamples()
}

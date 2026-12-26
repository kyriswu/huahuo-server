import { data, scenes, agentRates, agentScenes, llmKeys, agentQuote, ragFee } from './pricing.js'
import { $, fmt, money, price, links, controlPanel, grid } from './editor.js'
const { agents }=data
const quote=(q,hit)=>agentQuote(price,q,hit)
const mainBudgets=[...agentRates['personal-ip'],...agentRates.marketing]
const singleBudgets=Object.values(agentRates).flat().filter(id=>!mainBudgets.includes(id))
$('#agentBudgets').innerHTML=grid(mainBudgets)+
  controlPanel([...singleBudgets,'D02',...llmKeys,'C06','rerank'],'其他任务预算与模型单价')
const moreKeys=['moreSize','moreReads','moreOut','moreRag']
function renderFlows(){
 const hit=Number($('#agentCache').value),serial=$('#flowRead').value==='serial'
 const ui=moreKeys.map(id=>$('#'+id))
 if(ui.some(e=>!e.validity.valid)){
  $('#extraTotal').textContent='请检查上方额外用量，填写有效的非负整数。'
  $('#flowCards').innerHTML='';return
 }
 const [size,reads,out,rag]=ui.map(x=>x.valueAsNumber)
 const extra=quote({in:size*reads,out,net:0},hit).map(v=>v+rag*ragFee(price))
 const fees=q=>quote(q,hit).map((v,i)=>fmt(v+extra[i],7,3)).join(' – ')
 $('#extraTotal').textContent=extra[1]>0?'模型费试算已加额外费用 ¥'+extra.map(x=>fmt(x,8,5)).join(' – ')+'。':'试算只含创作流程。可展开上方试算加入材料和检索费用。'
 $('#flowCards').innerHTML=agents.filter(a=>a.staged).map(a=>{
  const first=a[serial?'serial':'group'],all=a[serial?'stagedSerial':'staged']
  return '<article class="flowtile"><h3>'+a.name+' · 暂定预算</h3><div class="budgetpair"><span>一次成稿 <b>¥'+fmt(price[agentRates[a.key][0]],8,2)+'</b></span><span>完整分步 <b>¥'+fmt(price[agentRates[a.key][1]],8,2)+'</b></span></div><div class="muted">模型费试算 · '+a.docs.length+' 份方法文件，共 '+a.filesTokens.toLocaleString()+' Token</div><div class="flowcost">一次成稿<strong>¥'+fees(first)+'</strong></div><div class="flowcost">分步共 '+all.turns.length+' 轮<strong>¥'+fees(all)+'</strong></div><div class="flowActual">实测 '+money(scenes[a.key==='marketing'?'marketingone':'ipone'].avg,6)+' / '+money(scenes[a.key==='marketing'?'marketingfull':'ipfull'].avg,6)+'<small>一次成稿各 3 份，分步确认各 1 份</small></div><details><summary>展开各轮基本费用</summary><div class="muted">'+all.steps.length+' 次模型请求，不含手动加项</div>'+all.turns.map((v,i)=>'<div class="flowpart"><span>'+(i+1)+' · '+v.name+'</span><span>¥'+quote({in:v.inputs,out:v.outputs,net:0},hit).map(x=>x.toFixed(3)).join(' – ')+'</span></div>').join('')+'<p class="muted">累计输入 '+all.in.toLocaleString()+'，输出 '+all.out.toLocaleString()+' Token</p></details></article>'
 }).join('')
}
$('#copyHit').innerHTML=$('#agentCache').innerHTML
$('#copyHit').onchange=()=>{$('#agentCache').value=$('#copyHit').value;renderAgents()}
$('#flowRead').onchange=renderFlows
$('#extraFees').oninput=renderFlows
$('#assetEvidence').innerHTML=links(['routing','readattach','assetquery','userstyle','twinsave','qe','qr'])
function moreUse(values){moreKeys.forEach((id,i)=>$('#'+id).value=values[i]);renderFlows()}
$('#addAssetCase').onclick=()=>moreUse([5000,10,0,1])
$('#clearAssetCase').onclick=()=>moreUse([0,1,0,0])
export function renderAgents(){
 $('#chatBudget').textContent=money(price.A01)+' / 轮'
 $('#ragQuote').textContent=money(ragFee(price))
 $('#agentTariff').textContent='DeepSeek 每百万 Token，命中输入、未命中输入、输出分别为空闲 '+[price.hit,price.miss,price.out].map(v=>money(v)).join(' / ')+'，高峰 '+[price.hitPeak,price.missPeak,price.outPeak].map(v=>money(v)).join(' / ')+'。独立搜索每次 '+money(price.A05)+'，读取网页每次 '+money(price.A06)+'。视频按已有文字稿示例，抽帧和视觉输入另算。'
 $('#copyHit').value=$('#agentCache').value
 renderFlows()
 const k=$('#agentMode').value,hit=Number($('#agentCache').value)
 $('#agentNote').textContent=({group:'入口单独读，其余每批至多读 3 份。前两项与上方一次成稿在相同条件下是一笔费用。',fixture:'每项都读 3 份方法文件，材料 300 Token、回复正文 800 Token，不联网。',serial:'每份文件单独读一次，多次携带前文使累计输入增加。'})[k]
 $('#agentRows').innerHTML=agents.filter(x=>k!=='fixture'||x.key!=='deep-positioning').map(x=>{
  const q=x[k],deep=x.key==='deep-positioning',fees=quote(q,hit)
  const task=k==='fixture'?'短任务 · 3 份方法文件':x.scenario
  const stats=q.steps.map(([label,n,m])=>'<li>'+label+' · '+n.toLocaleString()+' / '+m.toLocaleString()+'</li>').join('')
  return '<tr class="'+(deep?'separate':'')+'"><td><details><summary>'+x.name+'</summary><span class="muted">每步输入 / 输出 Token</span><ol>'+stats+'</ol></details><div class="muted">'+task+'</div><span class="smalltext">'+q.steps.length+' 次模型请求</span></td>'+fees.map(n=>'<td><strong>'+fmt(n,7,4)+'</strong></td>').join('')+'<td class="measureValue">'+(k==='fixture'?'—':money(scenes[agentScenes[x.key]].avg,6))+'</td>'+[q.steps.length,q.in,q.out].map(n=>'<td class="usage">'+n.toLocaleString()+'</td>').join('')+'</tr>'
 }).join('')
}
$('#agentMode').onchange=$('#agentCache').onchange=renderAgents
$('#agentLinks').innerHTML=links(['stagesip','stagesmarket','open48','history','delegate','jtest','delivery','summary','dpa','ds'])


renderAgents()

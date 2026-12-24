/* global document, location, localStorage, URL, Blob, window, setTimeout */
import data from './data.json';

const $=s=>document.querySelector(s),{items,groups,rates,refs,asr,agents}=data
const esc=s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const links = ids => [...new Set(ids)].map(key => {
 const [title, url] = refs[key]
 return url ? '<a target="_blank" rel="noopener noreferrer" href="'+esc(url)+'">'+esc(title)+' ↗</a>'
            : '<span class="muted">'+esc(title)+'</span>'
}).join(' ')
const key='huahuo-cost-20261224'
let notes={},group='',visible=[],selected='',idx=0
try{notes=JSON.parse(localStorage.getItem(key)||'{}')||{}}catch{ /* Storage unavailable. Keep the in-memory defaults. */ }
function persist(){try{localStorage.setItem(key,JSON.stringify(notes))}catch{$('footer').textContent='本地保存不可用，请在关闭前导出清单。'}}
const twinItems=items.filter(i=>['D04','D05','D06'].includes(i.id))
const twinUnits={'D04':'份资产','D05':'批','D06':'次'}
function twinAmount(id){return notes[id]?.twinCost??''}
function twinStatus(){
 const count=twinItems.filter(i=>twinAmount(i.id)!=='').length
 $('#twinState').textContent='已填 '+count+' / 3 项'+(count<3?'　·　未填项不按 0 元计算':'　·　以本机填写为准')
}
$('#twinInputs').innerHTML=twinItems.map(i=>'<div class="twinLine"><div><h3><span class="num">'+i.id+'</span>'+i.rate+'</h3><small>'+i.unit+'</small></div><div><p>'+i.work+'。</p><p class="muted">'+i.detail+'</p></div><label class="field">成本（元 / '+twinUnits[i.id]+'）<input type="number" data-fee="'+i.id+'" aria-label="'+i.rate+'成本" value="'+esc(twinAmount(i.id))+'" min="0" max="1000000000" step="any" placeholder="待核算" inputmode="decimal"></label></div>').join('')
$('#twinEvidence').innerHTML=links(['twinsave','twinapi','twinclient','userstyle'])
$('#twinInputs').oninput=e=>{
 const v=e.target,id=v.dataset.fee
 if(!id)return
 if(!v.validity.valid){$('#twinState').textContent='请输入有效的非负金额，本次修改未保存。';return}
 const n=notes[id]??={}
 n.twinCost=v.value===''?'':String(v.valueAsNumber)
 persist();twinStatus();render()
}
twinStatus()
const box=$('#item')
const allDone=()=>items.filter(i=>notes[i.id]?.done).length
function render(){
 const n=allDone()
 $('#count').textContent=n+' / '+items.length
 $('#fill').style.width=(100*n/items.length)+'%'
 const q=$('#search').value.toLowerCase().trim()
 const pool=items.filter(i=>(!$('#pending').checked||!notes[i.id]?.done)&&(!$('#mode').value||$('#mode').value===i.mode)&&(!$('#status').value||$('#status').value===i.status)&&(!q||[...Object.values(i),groups[i.group],rates[i.rate].name,notes[i.id]?.text].join(' ').toLowerCase().includes(q)))
 visible=pool.filter(i=>!group||i.group===group)
 $('#shown').textContent=visible.length+' 个环节'
 const list=[['','全部环节'],...Object.entries(groups)]
 $('#side').innerHTML=list.map(([g,title])=>'<button data-group="'+g+'" aria-pressed="'+(group===g)+'"><span>'+(g||'＋')+'</span>'+title+'<span class="push">'+pool.filter(x=>!g||x.group===g).length+'</span></button>').join('')+'<p class="hint">「代码」可查到实现路径<br>「需求」列入产品规划<br>「条件」需核对开关或合同<br><br>点任一行查看计量与依据，可做备注并逐项核对。</p>'
 let html='<div class="labelrow"><span>功能或后台步骤</span><span>具体消耗</span><span>记录单位</span><span></span></div>',prev=''
 for(const i of visible){
  if(i.group!==prev){prev=i.group;html+='<h2 class="group">'+prev+'　'+groups[prev]+'</h2>'}
  const d=notes[i.id]
  html+='<button class="entry" data-row="'+i.id+'"><span><b><span class="num">'+i.id+'</span>'+i.name+'</b><span class="meta">'+i.mode+' · '+i.status+(d?.text?' · 有备注':'')+(d?.done?' <span class="mark">✓ 已核对</span>':'')+'</span></span><span class="work">'+i.work+'</span><span class="unit"><span class="flag '+(i.status==='需求'?'gold':i.status==='条件'?'gray':'')+'">'+i.rate+'</span><span class="meta">'+i.unit+'</span></span><span class="arrow">›</span></button>'
 }
 $('#rows').innerHTML=visible.length?html:'<div class="body">没有符合条件的环节。 <button class="outline" id="clear">清空筛选</button></div>'
}
function detail(id){
 selected=id
 const i=items.find(x=>x.id===id), d=notes[id]||{}, r=rates[i.rate]
 const j=visible.findIndex(x=>x.id===id)
 box.innerHTML='<div class="dhead flex"><h2 id="dtitle"><span class="num">'+id+'</span>'+i.name+'</h2><button class="close push" aria-label="关闭" data-close>×</button></div><div class="body"><p class="muted">'+groups[i.group]+'　/　'+i.mode+' · '+({代码:'代码可查，未核生产账单',需求:'需求或规划，未确认上线',条件:'启用情况或供应商待查'})[i.status]+'</p><h3>记录单位 · '+i.unit+'</h3><p>'+i.work+'。</p><div class="box"><h3>'+r.name+'</h3><p class="mark">'+(twinUnits[id]?(twinAmount(id)===''?'待核算':'¥'+esc(twinAmount(id))+' / '+twinUnits[id]):r.price)+'</p>'+(twinUnits[id]?'<button class="toTwin" data-twin>填写数字孪生成本</button>':'')+'<p>'+r.detail+'</p>'+links([i.ref,...r.links])+'</div><h3>核对要点</h3><p>'+i.detail+'</p><label><b>核对备注</b><textarea rows="2" placeholder="记录实际用量、账单或待确认的问题">'+esc(d.text)+'</textarea></label><p class="hint">仅在本机保存，请勿填写账号密钥。</p></div><div class="actions"><button class="outline" data-next="-1" '+(j<=0?'disabled':'')+'>上一项</button><button class="outline" data-next="1" '+(j>=visible.length-1?'disabled':'')+'>下一项</button><button class="primary push" data-done>'+(d.done?'撤销核对':'已核对，继续')+'</button></div>'
 if(!box.open)box.showModal()
 box.scrollTop=0
 box.querySelector('textarea').oninput=e=>{(notes[id]??={}).text=e.target.value;persist()}
}
box.onclose=()=>{render();document.querySelector('[data-row="'+selected+'"]')?.focus({preventScroll:true})}
const method='<h2>一笔费用只归到一个任务</h2><p>提问、分派智能体、查资产、联网和写摘要，可以围绕同一次用户操作发生。用业务任务号串起每次真实请求，按请求编号去重，不再加一次整轮汇总。系统重试也要查费用。</p><p>公共采集、常驻服务器和存储分开按月看。只摊一次，保留失败和空闲造成的开销。只看平均值容易掩盖长对话和大文件，要分别看典型用量和高用量。</p>'
$('#price').innerHTML='<div class="sheet">'+method+'<p>代码只能说明有实现路径。12 月 23 日内测时，数字孪生、外部世界、今日选题等还未开放。行业动态按现行需求预留，书籍长文不计。</p>'+links(['spec2','asset','spec','logs'])+'</div><div class="rategrid">'+Object.entries(rates).map(([k,r])=>'<article class="rate"><h3>'+k+' · '+r.name+'</h3><strong>'+(r.price||'<button class="toTwin" data-twin>查看或填写单价</button>')+'</strong><p>'+r.detail+'</p>'+links(r.links)+'</article>').join('')+'</div>'
$('#datahelp').innerHTML='<h2>实际成本还差什么</h2><p>11 月 19 日至 12 月 18 日的企业用量截图有 13,704 次模型请求，共 1,506,943,463 Token。还缺功能归属、输入输出、缓存拆分和请求时间，无法据此得出一次聊天的实付金额。</p><p>每次请求记业务编号、模型、时间、用量、是否重试和结算金额。长录音可用同周期专用算力账单除以成功音频小时数。若混跑其他任务，先分摊。</p>'+links(['logs','fee','model'])
function agentQuote(q,hit){
 const a=(q.in*(1-.98*hit/100)+4*q.out)/1e6
 return [a+q.net*.005,a*2+q.net*.005]
}
const moreKeys=['moreSize','moreReads','moreOut','moreRag']
function renderFlows(){
 const hit=Number($('#agentCache').value),serial=$('#flowRead').value==='serial'
 const ui=moreKeys.map(id=>$('#'+id))
 if(ui.some(e=>!e.validity.valid)){
  $('#extraTotal').textContent='请检查上方额外用量，填写有效的非负整数。'
  $('#flowCards').innerHTML='';return
 }
 const [size,reads,out,rag]=ui.map(x=>x.valueAsNumber)
 const extra=agentQuote({in:size*reads,out,net:0},hit).map(v=>v+rag*.0050125)
 const fees=q=>agentQuote(q,hit).map((v,i)=>(v+extra[i]).toFixed(3)).join(' – ')
 $('#extraTotal').textContent=extra[1]>0?'模型费试算已加额外费用 ¥'+extra.map(x=>x.toFixed(5)).join(' – ')+'。':'试算只含创作流程。可展开上方试算加入材料和检索费用。'
 $('#flowCards').innerHTML=agents.filter(a=>a.staged).map(a=>{
  const first=a[serial?'serial':'group'],all=a[serial?'stagedSerial':'staged']
  return '<article class="flowtile"><h3>'+a.name+' · 暂定预算</h3><div class="budgetpair"><span>一次成稿 <b>¥'+a.budget[0].toFixed(2)+'</b></span><span>完整分步 <b>¥'+a.budget[1].toFixed(2)+'</b></span></div><div class="muted">模型费试算 · '+a.docs.length+' 份方法文件，共 '+a.filesTokens.toLocaleString()+' Token</div><div class="flowcost">一次成稿<strong>¥'+fees(first)+'</strong></div><div class="flowcost">分步共 '+all.turns.length+' 轮<strong>¥'+fees(all)+'</strong></div><details><summary>展开各轮基本费用</summary><div class="muted">'+all.steps.length+' 次模型请求，不含手动加项</div>'+all.turns.map((v,i)=>'<div class="flowpart"><span>'+(i+1)+' · '+v.name+'</span><span>¥'+agentQuote({in:v.inputs,out:v.outputs,net:0},hit).map(x=>x.toFixed(3)).join(' – ')+'</span></div>').join('')+'<p class="muted">累计输入 '+all.in.toLocaleString()+'，输出 '+all.out.toLocaleString()+' Token</p></details></article>'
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
function renderAgents(){
 $('#copyHit').value=$('#agentCache').value
 renderFlows()
 const k=$('#agentMode').value,hit=Number($('#agentCache').value)
 $('#agentNote').textContent=({group:'入口单独读，其余每批至多读 3 份。前两项与上方一次成稿在相同条件下是一笔费用。',fixture:'每项都读 3 份方法文件，材料 300 Token、回复正文 800 Token，不联网。',serial:'每份文件单独读一次，多次携带前文使累计输入增加。'})[k]
 $('#agentRows').innerHTML=agents.filter(x=>k!=='fixture'||x.key!=='deep-positioning').map(x=>{
  const q=x[k],deep=x.key==='deep-positioning',fees=agentQuote(q,hit)
  const task=k==='fixture'?'短任务 · 3 份方法文件':x.scenario
  const stats=q.steps.map(([label,n,m])=>'<li>'+label+' · '+n.toLocaleString()+' / '+m.toLocaleString()+'</li>').join('')
  return '<tr class="'+(deep?'separate':'')+'"><td><details><summary>'+x.name+'</summary><span class="muted">每步输入 / 输出 Token</span><ol>'+stats+'</ol></details><div class="muted">'+task+'</div><span class="smalltext">'+q.steps.length+' 次模型请求</span></td>'+fees.map(n=>'<td><strong>'+n.toFixed(4)+'</strong></td>').join('')+[q.steps.length,q.in,q.out].map(n=>'<td class="usage">'+n.toLocaleString()+'</td>').join('')+'</tr>'
 }).join('')
}
$('#agentMode').onchange=$('#agentCache').onchange=renderAgents
$('#agentLinks').innerHTML=links(['stagesip','stagesmarket','open48','history','delegate','jtest','delivery','summary','dpa','ds'])
$('#feeLinks').innerHTML=links(['joaccount','josuccess','tkfees','tksuccess','tkprice','joimpl','tkimpl','xhsfilm','multi'])
$('#dbLinks').innerHTML=links(['runmil','zfile','qe','zaccept','zpc','zcu','zilliz'])
renderAgents()
const presetKeys=['chat','asr','file','other','outline','audio','position','link','cloud','vector','database']
const presets=[
 ['AI 对话',[['主回复 · 未命中输入',3624],['主回复 · 命中输入',0],['主回复 · 计费输出',979],['独立搜索和抓取成功数',0],['摘要 · 未命中输入',1315],['摘要 · 命中输入',0],['摘要 · 计费输出',241]],'普通对话内部预算每轮 0.02 元。默认示例为第 5 轮，假设每次提问 49 字符、答复 300 字符、摘要 65 字符。工具与格式预留 2,000 个输入 Token，两次输出共预留 1,000 个思考 Token。各输入框按 Token 填，联网次数按成功请求填。','ds'],
 ['录音转写',[],'','logs'],
 ['文档解析',[['混合 PDF 页数',24],['有效负载率（%）',100]],'只估算 8 核 24 GiB 解析同类混合 PDF 的算力。轻量文本和符合条件的小 PDF 可以就地处理。普通文件导入默认不另做 AI 纲要、向量化或图谱。','doc'],
 ['其他用量',[['计费用量',1],['每单位成本（元）',''],['同一任务其他费用（元）',0]],'用于其他服务。用量和单价单位要一致。按百万 Token 报价时，先把用量除以一百万。未查到单价时留空。','spec2'],
 ['智能纲要',[['全部输入 Token',12000],['其中命中缓存 Token',0],['计费输出 Token',2000],['录音时长（分钟）',60]],'示例为一份新生成的智能纲要。全部输入含逐字稿和提示词，输出含可能的思考用量。时长只影响转写预算，录音变化时请同时修改实际用量。','ds'],
 ['录音与纲要',[['转写总时长（分钟）',60],['新生成纲要（份）',1]],'按暂定的内部成本预算，转写每小时 0.30 元，每新生成一份智能纲要 0.04 元。直接读取现有纲要不重复计。'],
 ['深度定位',[['访谈及报告轮数',20],['平均每轮模型请求数',2],['每次平均输入 Token',32000],['每次平均计费输出 Token',1000],['输入缓存命中率（%）',50]],'示例含访谈、工具往返、工作记忆和报告。10 个推荐主题可以交叉进行，13 章报告没有固定轮数。输入输出均按请求平均，生成报告已计入。'],
 ['链接导入',[['实际转写音轨（分钟）',10],['新生成纲要（份）',1],['平台接口合计（元）','',true],['转码、索引等其他费用（元）','',true]],'纯图文将转写填 0。抖音、小红书、B 站、公众号按后台选定的供应商和实际请求计费。小宇宙公开单集可直读。未知金额留空，确认没有费用时填 0。'],
 ['云空间',[['平均实际占用（GB）',1],['存放天数',30],['每 GB 每 30 天（元）',0.15],['另付出网 GB','',true],['每 GB 出网费（元）','',true]],'只按实际占用估算。旧账单 2 TB 同城冗余包每月 276 元，用满折合约 0.135 元/GB·月。不要把包内存储再按量加一遍。流量已被覆盖时填 0。'],
 ['向量与检索',[['正文向量输入 Token',10000],['查询向量输入 Token',0],['重排输入 Token',0]],'非文件资产按实际向量模型输入计。仅按关键词搜索不走向量和重排。以问题 100、重排 10,000 为例，两项模型费 0.0050125 元。'],
 ['数据库',[['Milvus 月费（元）',''],['Manticore 月费（元）',''],['PostgreSQL 月费（元）',''],['Redis 月费（元）',''],['当月活跃用户数','']],'仅填归属于花火的实际月支出，空缺不当 0。共用实例先拆分，已摊入其他项目的费用剔除。没有该项费用填 0。']
]
const currency=n=>'¥'+n.toLocaleString('zh-CN',{maximumFractionDigits:8})
function calculator(j){
 idx=j
 $('#tabs').innerHTML=[0,5,6,2,7,8,9,10,1,4,3].map(k=>[presets[k][0],k]).map(([label,k])=>'<button data-calc="'+k+'" aria-pressed="'+(idx===k)+'">'+label+'</button>').join('')
 $('#suppliers').hidden=j!==7
 $('#dbhelp').hidden=j!==10
 $('#asrpanel').hidden=j!==1
 $('#datahelp').hidden=j!==0
 $('#outlinehelp').hidden=j!==4
 if(j===1){showAsr();return}
 const [title,fields,info]=presets[j]
 const widgets=fields.map(([label,v,optional],i)=>{
   const integer=j===0||j===9||j===4&&i<3||j===2&&i===0||[5,7].includes(j)&&i===1||j===6&&i===0||j===10&&i===4
   const min=j===2&&i===1||j===6&&i===1?0.000001:j===6&&i===0||j===10&&i===4?1:0
   const max=j===2&&i===1||j===6&&i===4?100:1e12
   return '<label class="field">'+label+'<input type="number" step="'+(integer?'1':'any')+'" min="'+min+'" max="'+max+'" placeholder="'+(optional?'未知可留空':'待填写')+'" value="'+v+'" '+(optional?'':'required')+'></label>'
 }).join('')
 const extra=j===7?'<label class="field">快速填入单条接口费（元）<select id="providerCost"><option value="">手动填入或暂不计</option>'+[['JustOne · 抖音 / B 站 / 公众号',.10],['JustOne · 抖音 / B 站加转链',.20],['JustOne · 小红书详情',.15],['JustOne · 小红书加转链或补查',.30],['JustOne · 小红书加转链和补查',.45],['TikHub · 抖音',.007],['TikHub · 小红书 / 公众号',.07],['TikHub · B 站单 P',.014],['小宇宙 · 公开单集直读',0]].map(([label,v])=>'<option value="'+v+'">'+label+' · '+v+'</option>').join('')+'</select></label>':j===0?'<div class="asrbar">'+[1,5,10].map(n=>'<button data-conversation="'+n+'">第 '+n+' 轮</button>').join('')+'</div>':j===6?'<div class="asrbar">'+[0,50,90].map(n=>'<button data-hit="'+n+'">命中 '+n+'%</button>').join('')+'</div>':''
 $('#inputs').innerHTML='<h3>'+title+(j===10?' · 待填账单':j===5?' · 暂定预算':' · 示例用量')+'</h3>'+extra+'<div class="fields">'+widgets+'</div><p class="muted">'+info+'</p><button class="outline" data-calc="'+idx+'">'+(j===10?'清空试算':'恢复示例')+'</button>'
 if(j===7){
  const source=$('#providerCost'),fee=$('#inputs').querySelectorAll('input')[2]
  source.onchange=()=>{fee.value=source.value;calc()}
  fee.oninput=()=>{source.value=''}
 }
 calc()
}
function showAsr(){
 $('#inputs').innerHTML='<label class="field">业务场景<select id="scene">'+asr.scenarios.map((s,k)=>'<option value="'+k+'" '+(k===1?'selected':'')+'>'+s[0]+'</option>').join('')+'</select></label><div class="fields"><label class="field">累计音频（分钟）<input id="mins" type="number" min="0" max="1000000000" step="any" value="60" required></label><label class="field">低价资源占比（%）<input id="share" type="number" min="0" max="100" step="any" placeholder="未知可留空"></label></div><div class="asrbar">'+[5,30,60,180,300,1000].map(n=>'<button data-mins="'+n+'">'+n+' 分钟</button>').join('')+'</div><p class="muted">占比按低价 GPU 处理的音频分钟计算，剩余分钟按常规 GPU 计算。CPU 回退另核。</p>'
 $('#asrpanel').innerHTML='<h2>同样的音频时长，处理方式不同要花多少钱？</h2><p class="muted">来自部署同事的六种场景估算。选择下方场景可切换上方结果。金额均为人民币。</p><div class="ascroll"><table><thead><tr><th>场景</th><th>千分钟低价</th><th>千分钟常规</th><th class="scaled">折算低价</th><th class="scaled">折算常规</th></tr></thead><tbody id="scenarios"></tbody></table></div><p class="muted">单独启停假设每条录音各启动一次，处理完就释放。实际有任务排队时可以复用已启动的机器。固定时长任务按总分钟等比例折算，只有整条数对应真实批次。</p><details><summary>查看六种算力的机时价格和吞吐量</summary><div class="ascroll"><table><thead><tr><th>资源</th><th>音频分钟 / 机时</th><th>低价 / 机时</th><th>常规 / 机时</th><th>低价 / 千分钟</th><th>常规 / 千分钟</th></tr></thead><tbody>'+asr.gear.map((cells,i)=>'<tr class="'+(i===2?'pick':'')+'">'+cells.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'</tbody></table></div><p>长录音实测主力 GPU 每机时可处理 2,111 分钟。其余资源的吞吐量为估算。优先使用低价 GPU，资源不足再调常规 GPU 或 CPU。未报价处保留空缺。</p></details><p class="muted">来源为 2026 年 12 月 24 日收到的《花火语音转写成本估算》。场景单价照录原表，已包含对应的利用率和启停影响。真实千分钟成本要用同期转写算力账单除以成功音频分钟，再乘 1,000。</p>'+links(['logs','pool'])
 $('#scene').onchange=calc
 calcAsr()
}
function asrQuote(scene,minutes,share){
 const [label,low,normal,unit]=scene,lo=low*minutes/1000,hi=normal*minutes/1000
 return {label,lo,hi,mixed:share===null?null:lo*share/100+hi*(100-share)/100,unit}
}
function calcAsr(){
 const r=$('#result'),m=$('#mins'),p=$('#share'),k=Number($('#scene').value)
 const valid=m.validity.valid,minutes=m.valueAsNumber
 const share=p.value===''?null:p.valueAsNumber
 const sums=asr.scenarios.map(s=>asrQuote(s,minutes,share))
 document.querySelectorAll('[data-mins]').forEach(x=>x.setAttribute('aria-pressed',String(Number(x.dataset.mins)===minutes)))
 document.querySelectorAll('.scaled').forEach((el,n)=>el.textContent=(valid?minutes+' 分钟':'折算')+(n?'常规':'低价'))
 $('#scenarios').innerHTML=asr.scenarios.map(([title,low,normal],i)=>'<tr class="'+(i===k?'pick':'')+'"><td><button data-scene="'+i+'" aria-pressed="'+(i===k)+'">'+title+'</button></td><td>'+low.toFixed(2)+'</td><td>'+normal.toFixed(2)+'</td><td>'+(valid?currency(sums[i].lo):'—')+'</td><td>'+(valid?currency(sums[i].hi):'—')+'</td></tr>').join('')
 if(!valid||!p.validity.valid){r.textContent=valid?'低价资源占比请填 0 到 100，或留空。':'请填写有效的音频分钟数。';return}
 const {lo,hi,unit,mixed,label}=sums[k]
 let how='累计 '+minutes+' 分钟'
 if(unit)how+=minutes%unit===0?' · 共 '+(minutes/unit)+' 条':' · 等量折算，非整条'
 const single=unit?'<p>每条 '+unit+' 分钟录音约 '+currency(asr.scenarios[k][1]*unit/1000)+' 至 '+currency(asr.scenarios[k][2]*unit/1000)+'。</p>':''
 r.innerHTML='<h3>'+how+' · 转写预算</h3><strong>'+currency(minutes*.005)+'</strong><p>每音频小时 0.30 元。下方场景仅供比较，不与预算相加。</p><div class="br"><div class="asrprices"><div>全用低价资源<strong>'+currency(lo)+'</strong></div><div>全用常规资源<strong>'+currency(hi)+'</strong></div></div>'+(mixed===null?'':'<div class="summarycost">低价占 '+share+'% 时<strong>'+currency(mixed)+'</strong></div>')+'</div><b>'+label+'</b>'+single+'<p>仅含 ASR 转写算力，未计智能纲要、声纹匹配和存储。此处为场景估算。</p>'
}
function outlineQuote(total,hit,output,minutes){
 const cost=(total-hit+.02*hit+4*output)/1e6
 const asrCost=minutes*.005
 return {cost,peak:cost*2,asrCost,lowTotal:cost+asrCost,highTotal:cost*2+asrCost}
}
function calc(){
 if(idx===1){calcAsr();return}
 const f=[...$('#inputs').querySelectorAll('input')],r=$('#result')
 if(f.some(el=>!el.validity.valid)){r.textContent=f.some(el=>el.value==='')?'填写用量和单价后试算，空白不作零处理。':'请核对输入。数量应符合单位要求，比例不超过 100%，人数和有效负载率须大于 0。';return}
 const [a,b,c,d,e,h,g]=f.map(x=>x.valueAsNumber)
 let values=[],info,ids=[]
 if(idx===4){
  if(b>a){r.textContent='命中缓存的用量不能超过全部输入。';return}
  const q=outlineQuote(a,b,c,d)
  r.innerHTML='<h3>一份智能纲要 · 估算</h3><div class="br"><div class="asrprices"><div>空闲时段<strong>'+currency(q.cost)+'</strong></div><div>高峰时段<strong>'+currency(q.peak)+'</strong></div></div></div><p>'+d+' 分钟转写预算　'+currency(q.asrCost)+'</p><div class="summarycost">转写和纲要合计<strong>'+currency(q.lowTotal)+' – '+currency(q.highTotal)+'</strong></div><p>仅含这两项。未计自动起标题、声纹、存储等费用。</p>'+links(['ds','outline','model'])
  return
 }
 let big=1
 if(idx===0){
  big=2
  const reply=(a+.02*b+4*c)/1e6,summary=(e+.02*h+4*g)/1e6,calls=.005*d
  values=[['空闲时段',reply+summary+calls],['高峰时段',2*(reply+summary)+calls],['空闲 · 主回复',reply],['空闲 · 摘要',summary],['独立搜索与抓取',calls]]
  info='按 DeepSeek Flash 同时段估算，独立工具费不随时段翻倍。未含其他检索、图片、存储和平台费用。';ids=['ds','summary','sumgen','chatindex']
 }else if(idx===2){
  values=[['文档解析算力',1.200672/36.69/60*a*100/b]]
  info='每机时 1.200672 元，满载每分钟 36.69 页。Manticore 关键词检索、数据库及原件存储另计。';ids=['acs','bench','filedoc']
 }else if(idx===5){
  values=[['两项合计',a*.005+b*.04],['语音转写',a*.005],['智能纲要',b*.04]]
  info='不含自动标题、声纹、向量、图谱和存储。';ids=['cflow','outline']
 }else if(idx===6){
  const runs=a*b,inp=runs*c,out=runs*d,base=(inp+4*out)/1e6,amt=base-inp*.98*e/1e8
  big=2;values=[['空闲时段',amt],['高峰时段',amt*2],['零命中 · 空闲',base],['零命中 · 高峰',base*2]]
  info='合计 '+runs.toLocaleString('zh-CN')+' 次请求，输入 '+inp.toLocaleString('zh-CN')+'，输出 '+out.toLocaleString('zh-CN')+' Token。用量和命中率为情景假设，非实付。';ids=['ds','dpa','position','dpr','dpt']
 }else if(idx===7){
  const fees=[c,d],missing=fees.some(Number.isNaN)
  values=[[missing?'已知小计 · 尚有待核项':'所填项目合计',a*.005+b*.04+fees.filter(Number.isFinite).reduce((x,y)=>x+y,0)],['转写',a*.005],['纲要',b*.04]]
  fees.forEach((x,i)=>{if(Number.isFinite(x))values.push([i?'其他处理':'平台接口',x])})
  info=missing?'未含'+[Number.isNaN(c)?'平台接口':'',Number.isNaN(d)?'转码、索引等其他费用':''].filter(Boolean).join('和')+'。':'长期保留的文件按 GB 和时长另计。'
  ids=['platform','linkflow','linkprovider','linkaudio']
 }else if(idx===8){
  const storage=a*b*c/30, both=Number.isFinite(d)&&Number.isFinite(e)
  values=both?[['已填费用合计',storage+d*e],['对象存储',storage],['实际出网',d*e]]:[['仅对象存储',storage]]
  info=(both?'已含填写的出网费用。':'出网量或单价未填，本次仅显示存储。')+'未含读写请求、数据库、副本备份及其他服务。';ids=['ossdemo','storage']
 }else if(idx===9){
  values=[['模型费用合计',((a+b)*.125+c*.5)/1e6],['正文向量',a*.125/1e6],['查询向量',b*.125/1e6],['候选重排',c*.5/1e6]]
  info='一小时样本平均约 28 段。若实际向量输入为 12,000 Token，约 0.0015 元。数据库的存储与读写另算。';ids=['qe','qr','chunk','filefilter']
 }else if(idx===10){
  values=[['每活跃用户 · 每月',(a+b+c+d)/e],['共享服务合计',a+b+c+d]]
  info='只用作分摊参考。不能把同一批支出再按查询次数全额加一遍。';ids=['milvus','grindex','filedoc','chatindex','zilliz']
 }else{
  values=[['本次合计',a*b+c]];info='计费用量 × 每单位成本 ＋ 本次其他费用。按同一币种结算，避免把已包含的单项重复相加。'
 }
 r.innerHTML='<h3>试算金额</h3><div class="br">'+values.map(([label,n],k)=>k<big?'<div>'+label+'<strong>'+currency(n)+'</strong></div>':'<div class="flex"><span>'+label+'</span><b>'+currency(n)+'</b></div>').join('')+'</div><p>'+info+'</p>'+links(ids)
}
function tab(name){
 for(const b of document.querySelectorAll('[data-tab]')){
  b.setAttribute('aria-selected',String(b.dataset.tab===name))
  $('#'+b.dataset.tab).hidden=b.dataset.tab!==name
 }
 window.scrollTo(0,0)
}
function download(){
 const rows=[['序号','分组','功能','触发','依据','消耗','单位','核算项目','单价或参考样本','价格条件','核对说明','核对状态','备注','来源','单价依据'],...items.map(i=>{
  const r=rates[i.rate],n=notes[i.id]
  return [i.id,groups[i.group],i.name,i.mode,i.status,i.work,i.unit,i.rate,r.price||n?.twinCost||'',r.detail,i.detail,n?.done?'已核对':'待核对',n?.text||'',refs[i.ref][1]||refs[i.ref][0],r.links.map(k=>refs[k][1]||refs[k][0]).join(' ')]
 })]
 const csv=rows.map(line=>line.map(v=>'"'+(/^\s*[=+\-@]/.test(v)?"'":"")+v.replaceAll('"','""')+'"').join(',')).join('\r\n')
 const link=document.createElement('a')
 link.href=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv;charset=utf-8'}));link.download='花火App持续成本核对.csv';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),3000)
}
document.addEventListener('click',e=>{
 const b=e.target.closest('button')
 if(!b)return
 const d=b.dataset
 if('conversation' in d){
  const n=Number(d.conversation),input=$('#inputs').querySelectorAll('input')
  ;[2808+204*(n-1),0,979,0,125+238*n,0,241].forEach((v,i)=>input[i].value=v)
  $('#inputs h3').textContent='AI 对话 · 第 '+n+' 轮'
  calc();return
 }
 if('hit' in d){$('#inputs').querySelectorAll('input')[4].value=d.hit;calc();return}
 if('mins' in d){$('#mins').value=d.mins;calcAsr();return}
 if('scene' in d){$('#scene').value=d.scene;calcAsr();$('#scene').scrollIntoView({block:'center'});return}
 if('twin' in d){if(box.open)box.close();tab('twin');return}
 if(d.tab)tab(d.tab)
 if('calc' in d){calculator(Number(d.calc));tab('calc')}
 if('group' in d){group=d.group;render()}
 if(d.row)detail(d.row)
 if('close' in d)box.close()
 if('next' in d){const next=visible[visible.findIndex(x=>x.id===selected)+Number(d.next)];if(next)detail(next.id)}
 if('done' in d){
  const pos=visible.findIndex(x=>x.id===selected),n=notes[selected]??={}
  n.done=!n.done;persist()
  const next=n.done?visible.slice(pos+1).find(i=>!notes[i.id]?.done):null
  render()
  if(next)detail(next.id);else box.close()
 }
 if(b.id==='clear'){group='';$('#search').value=$('#mode').value=$('#status').value='';$('#pending').checked=false;render()}
 if(b.id==='export')download()
})
$('#inputs').addEventListener('input',calc)
$('.opt').addEventListener('input',render)
function openSection(){
 if(location.hash==='#twin'){calculator(0);tab('twin');return}
 if(location.hash==='#agents'){calculator(0);tab('agents');return}
 const j=presetKeys.indexOf(location.hash.slice(1))
 if(j!==-1){calculator(j);tab('calc')}
 else{calculator(0);tab('list')}
}
render();openSection()
window.addEventListener('hashchange',openSection)

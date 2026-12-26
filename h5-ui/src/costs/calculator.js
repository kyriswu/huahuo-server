import { data, samples, scenes, catalog, llmKeys, rates, model, recording, ragFee, asrQuote, gearFee, routeCost } from './pricing.js'
import { $, all, price, links, money, fmt, esc, table, row, controlPanel, priced, asrKeys, routeKeys } from './editor.js'
import { rateExample } from './catalog.js'

const presets=[
  ['chat','AI 对话',[
    ['主回复 · 未命中输入',3624],['主回复 · 命中输入',0],['主回复 · 计费输出',979],['独立搜索成功数',0],
    ['摘要 · 未命中输入',1315],['摘要 · 命中输入',0],['摘要 · 计费输出',241],['独立抓取成功数',0],
  ],'按 Token 填用量，思考已含在输出里。示例为第 5 轮，主回复与摘要一起计入一轮。',['A01',...llmKeys]],
  ['asr','录音转写',[['累计音频（分钟）',60,'decimal'],['低价资源占比（%）','','optional',100]],
    '按低价 GPU 处理的音频分钟占比混合。两种场景费用与自建预算分别展示。',['B02','txPack']],
  ['file','文档解析',[['混合 PDF 页数',24],['有效负载率（%）',100,'positive',100]],
    '按 8 核 24 GiB、满载每分钟 36.69 页测算。手填每页单价后优先使用手填值。',['docHour','docPage']],
  ['other','其他用量',[['计费用量',1,'decimal'],['同一任务其他费用',0,'decimal']],
    '用量与报价单位保持一致，例如按百万 Token 报价时，1 万 Token 填 0.01。其他费用按同币种填。',[]],
  ['outline','智能纲要',[['全部输入 Token',12000],['其中命中缓存 Token',0],['计费输出 Token',2000],['录音时长（分钟）',60,'decimal']],
    '全部输入含逐字稿和提示词。录音时长只影响转写预算，模型用量按实际长度填写。',['C02','B02',...llmKeys.slice(0,6)]],
  ['audio','录音与纲要',[['转写总时长（分钟）',60,'decimal'],['新生成纲要（份）',1]],
    '按实际时长和新生成份数计算。读取已有纲要不重复计费。',['B02','C02']],
  ['position','深度定位',[['访谈及报告轮数',20,'integerPositive'],['平均每轮模型请求数',2,'positive'],
    ['每次平均输入 Token',32000,'decimal'],['每次平均计费输出 Token',1000,'decimal'],['输入缓存命中率（%）',50,'decimal',100]],
    '用平均用量估算每份完整定位，已含访谈、工具往返、记忆和报告。实际轮数随访谈变化。',['D02',...llmKeys.slice(0,6)]],
  ['link','链接导入',[['实际转写音轨（分钟）',10,'decimal'],['新生成纲要（份）',1],
    ['平台接口合计（元）','','optional'],['转码、索引等其他费用（元）','','optional']],
    '可选择一条调用路径自动带入接口费，也可以手填合计。纯图文的音轨填 0，未知费用留空。',['B02','C02','fx']],
  ['cloud','云空间',[['平均实际占用（GB）',1,'decimal'],['存放天数',30,'decimal'],['另付出网（GB）','','optional'],
    ['写请求（万次）',0,'decimal'],['读请求（万次）',0,'decimal']],
    '按 30 天折算月用量。资源包覆盖的部分不要再计按量价。',['H01','H02','ossWrite','ossRead']],
  ['vector','向量与检索',[['正文向量输入 Token',10000],['查询向量输入 Token',0],['重排输入 Token',0]],
    '按实际模型输入核算。普通文档只走关键词检索时不计向量费。',['C06','rerank']],
  ['database','数据库',[['当月活跃用户数','','integerPositive'],['计算资源（CU·小时）',720,'decimal'],['平均存储（GB）',0,'decimal']],
    '按同一期间的归属金额分摊。默认含测试数据库月均和向量库账单快照。共用服务从 H04 分出后填入，避免再加整机费。',['H03','manticore','pg','redis','rdsAnnual','cu','dbStorage']],
]
export const presetKeys=presets.map(p=>p[0])
const options=(list,selected)=>list.map(([k,text])=>`<option value="${esc(k)}" ${String(k)===String(selected)?'selected':''}>${esc(text)}</option>`).join('')
const select=(id,label,choices,value)=>`<label class="field">${label}<select id="${id}">${options(choices,value)}</select></label>`
const choices={scene:'1', providerCost:'', storagePrice:'H01',transferPrice:'H02',otherPrice:'other'}
const saved=new Map()
const paths=[...samples.routes,{label:'小宇宙 · 公开单集直读',provider:'直读',rates:['pod'],kind:'链接导入'}]
let current=-1

function providerOptions() {
  return options([['','手动填入或暂不计'],...paths.flatMap((q,i)=>q.rates.length?
    [[i,q.provider+' · '+q.label+'　'+money(routeCost(price,q.rates))]]:[])],choices.providerCost)
}
function beforeFields(j) {
  switch(j) {
    case 0:return '<div class="asrbar">'+[1,5,10].map(n=>`<button data-conversation="${n}">第 ${n} 轮</button>`).join('')+'</div>'
    case 1:return select('scene','业务场景',data.asr.scenarios.map(([l],k)=>[k,l]),choices.scene)
    case 3:return select('otherPrice','选择计费项目',catalog.map(q=>[q.id,q.label+'（'+(q.currency==='USD'?'美元':'元')+' / '+q.unit+'）']),choices.otherPrice)
    case 6:return '<div class="asrbar">'+[0,50,90].map(n=>`<button data-hit="${n}">命中 ${n}%</button>`).join('')+'</div>'
    case 7:return `<label class="field">单条接口费（元）<select id="providerCost">${providerOptions()}</select></label>`
    case 8:return select('storagePrice','存储单价口径',[['H01','标准同城冗余参考价'],['ossNet','本期折后价'],['ossPack','旧包用满折算单价']],choices.storagePrice)+
      select('transferPrice','出网单价口径',[['H02','账单加权或手填'],['ossDay','08–24 时'],['ossNight','00–08 时']],choices.transferPrice)
    default:return ''
  }
}

function editors() {
  let ids=presets[current][4]
  if (current===7 && choices.providerCost!=='')ids=[...ids,...paths[Number(choices.providerCost)].rates]
  if (current===8)ids=[choices.storagePrice,choices.transferPrice,'ossWrite','ossRead']
  if (current===3)ids=[choices.otherPrice,...(rates[choices.otherPrice].currency==='USD'?['fx']:[])]
  $('#calcRates').innerHTML=controlPanel([...new Set(ids)],'在这里修改单价',true)
}

const values=()=>all('#inputs input[data-amount]')
const remember=()=>saved.set(current,values().map(x=>x.value))
const field=(info,i)=>{
  const [label,start,type='',max=1e12]=info
  const integer=type===''||type==='integerPositive', positive=type==='positive'||type==='integerPositive'
  const optional=type==='optional',id=current===1?['mins','share'][i]:'amount'+i
  return `<label class="field">${label}<input type="number" data-amount="${i}" id="${id}" min="${positive?(integer?1:0.000001):0}"
    max="${max}" step="${integer?1:'any'}" inputmode="${integer?'numeric':'decimal'}" value="${esc(saved.get(current)?.[i]??start)}"
    placeholder="${optional?'未知可留空':'待填写'}" ${optional?'':'required'}></label>`
}

export function calculator(j,reset=false) {
  if(!presets[j])return
  if (reset) {
    saved.delete(j)
    if(j===1)choices.scene='1'
    if(j===7)choices.providerCost=''
    if(j===8){choices.storagePrice='H01';choices.transferPrice='H02'}
    if(j===3)choices.otherPrice='other'
  }
  current=j
  const [,title,fields,info]=presets[j]
  $('#tabs').innerHTML=[0,5,6,2,7,8,9,10,1,4,3].map(k=>`<button data-calc="${k}" aria-pressed="${k===j}">${presets[k][1]}</button>`).join('')
  $('#inputs').innerHTML=`<h3>${title}</h3>${beforeFields(j)}
    <div class="fields">${fields.map(field).join('')}</div>
    ${j===1?'<div class="asrbar">'+[5,30,60,180,300,1000].map(n=>`<button data-mins="${n}">${n} 分钟</button>`).join('')+'</div>':''}
    <p class="muted">${info}</p><button class="outline" id="restoreUsage">恢复示例用量</button>`
  editors()
  $('#calcNotes').innerHTML=j===1?`<div class="sheet" id="asrpanel">
    <h2>相同录音时长，不同调度成本</h2>
    <p>按部署同事的六种场景估算。点场景切换，编辑千分钟价会优先使用手填值，恢复后跟随主力 GPU 机时价。</p>
    <div id="asrTable"></div>${controlPanel(asrKeys.filter(k=>k.startsWith('scene')),'修改六个场景单价')}
    <details><summary>六种算力的机时价和吞吐</summary><div id="gearTable"></div>
    <p>主力 GPU 实测每机时可处理 2,111 分钟长录音，其他资源为估算。按每机时单价除以吞吐再乘 1,000 得到千分钟价。</p>
    ${controlPanel(asrKeys.filter(k=>k.startsWith('gear')),'修改机时单价',true)}</details>
    <p id="packInfo"></p>${links(['logs','pool','tx'])}</div>`
    :j===7?`<div class="sheet" id="suppliers"><h2>链接与行业动态 · 接口试算</h2>
     <p>使用本次模拟返回验证过的调用路线。只有公开播客实际访问网页。单价修改会同步到上方选中的路线。</p>
     <div id="routeTable"></div>${controlPanel([...routeKeys,'pod','fx'],'修改全部链接单价')}
     <p>直取 ID 可以省转链，小红书视频可能需要补查播放地址。B 站多段可能重复请求。每条链接只按后台实际采用的一家供应商核算。</p>
     ${links(['joaccount','josuccess','tkfees','tksuccess','tkprice','joimpl','tkimpl','xhsfilm','multi'])}</div>`
    :'<div class="sheet" id="calcHelp"></div>'
  refreshCalculator()
}

function showASR(f,valid) {
  const minutes=f[0].valueAsNumber, share=f[1].value===''?null:f[1].valueAsNumber
  const selected=Number(choices.scene)
  const sums=data.asr.scenarios.map((_,i)=>asrQuote(price,i,minutes,share))
  all('[data-mins]').forEach(x=>x.setAttribute('aria-pressed',String(Number(x.dataset.mins)===minutes)))
  $('#asrTable').innerHTML=table(['场景','低价 / 千分钟','常规 / 千分钟','低价折算','常规折算'],
    sums.map((s,i)=>`<tr class="${i===selected?'pick':''}"><td><button data-scene="${i}" aria-pressed="${i===selected}">${s.label}</button></td>
    <td>${money(s.low)}</td><td>${money(s.standard)}</td><td>${valid?money(s.lo):'—'}</td><td>${valid?money(s.hi):'—'}</td></tr>`).join(''))
  $('#gearTable').innerHTML=table(['资源','音频分钟 / 机时','低价 / 机时','常规 / 机时','低价 / 千分钟','常规 / 千分钟'],
    data.asr.gear.map(([name,speed],i)=>row([name,speed,money(price['gear'+i+'_0']),money(price['gear'+i+'_1']),
      ...[0,1].map(j=>gearFee(price,i,j).map(v=>money(v,2)).join(' – ')||'—')])).join(''))
  $('#packInfo').textContent='若转由腾讯录音文件识别，按 '+money(price.txPack)+' / 60 小时包计算，满用 '+money(price.txPack/60)+' / 小时。4 包共 '+money(price.txPack*4)+'。12 月 25 日已用 46.86 小时，剩余 193.14 小时。与自建 ASR 和实时听写分开核算。'
  const q=sums[selected]
  return [['自建转写预算',price.B02*minutes/60],['低价算力估算',q.lo],['常规算力估算',q.hi],
    ...(share==null?[]:[['混合算力估算',q.mixed]]),...(q.unit?[['单条低价',q.low*q.unit/1000],['单条常规',q.standard*q.unit/1000]]:[])]
}

function showLink(f) {
  const key=choices.providerCost
  $('#providerCost').innerHTML=providerOptions()
  if (key!=='')f[2].value=String(Number(routeCost(price,paths[Number(key)].rates).toFixed(10)))
  $('#routeTable').innerHTML=`<p>1 美元按 ${money(price.fx)} 计算。未发请求的失败路径留空。</p>`+
    table(['平台与情形','供应商','请求数','原币金额','人民币'],paths.map((q,i)=>{
      const usd=q.provider==='TikHub',value=q.rates.reduce((a,b)=>a+price[b],0)
      const original=q.rates.length?(usd?'US$'+fmt(value):money(value)):'—'
      return row([`<button class="linkBtn" data-supplier="${i}" ${q.rates.length?'':'disabled'}>${esc(q.label)}</button><small>${q.kind}</small>`,q.provider,q.rates.length,original,money(routeCost(price,q.rates))])
    }).join(''))
}

function exampleNotes(j) {
  const [title,text,ids]=({
    0:['对话与摘要','使用当前单价试算。聊天每轮预算 '+money(price.A01)+'，含后台摘要。每次按请求时段分别计算，独立工具费不会翻倍。普通短问实测 '+money(scenes.plain.avg,6)+' / 轮。',['ds','summary','sumgen','chatindex']],
    2:['文档与扫描页',rateExample('文档')+' 轻量文本与部分小 PDF 可直接处理。原件存储、索引和其他服务另计。',['acs','bench','filedoc']],
    3:['金额的单位','美元费用单列换算。估算额外用量时，已包含的调用不能重复相加。',['spec2']],
    4:['智能纲要','一份新纲要暂按 '+money(price.C02)+'。9 个完整小时的材料平均约 11,116 个逐字稿 Token，加模板等约 1,042 个。每多 1,000 个输出 Token，空闲多 '+money(price.out/1000)+'，高峰多 '+money(price.outPeak/1000)+'。',['ds','outline','model']],
    5:['预算与实测分开看',rateExample('纲要')+' 三段一小时录音的首份纲要平均 '+money(scenes.first60.avg,6)+'。按当前转写预算相加约 '+money(price.B02+scenes.first60.avg,6)+'，不含标题、洞察、声纹、向量和存储。',['cflow','outline']],
    6:['一次完整定位','试算与预算分开。实测 3 份，每份 7 至 9 轮，平均 '+money(scenes.deep.avg,6)+'。实际过程覆盖到 13 章终稿。',['ds','dpa','position','dpr','dpt']],
    8:['空间与流出流量',rateExample('存储')+' 参考价 '+money(price.H01)+' 和本期折后 '+money(price.ossNet)+' 均按 GB·月。',['ossdemo','storage']],
    9:['向量与关键词',rateExample('检索')+' 符合条件的录音转写、图片解读、链接和创作正文进入向量流程。普通文档默认使用关键词索引，数据库另算。',['qe','qr','chunk','filefilter']],
    10:['数据库分摊',rateExample('数据')+' 账单中 Milvus 只取云市场结算，不叠加控制台概览。普通文件用 Manticore。缺少月费的服务没有计入，确认无费用填 0。',['runmil','zfile','qe','zaccept','zpc','zcu','zilliz']],
  })[j]
  $('#calcHelp').innerHTML=`<h2>${title}</h2><p>${text}</p>${links(ids)}`
}

function result(lines,note) {
  $('#result').innerHTML=`<h3>试算金额</h3><div class="br">${lines.map(([label,value],i)=>
    !i?`<div>${label}<strong>${typeof value==='string'?value:money(value)}</strong></div>`:
    `<div class="flex"><span>${label}</span><b>${typeof value==='string'?value:money(value)}</b></div>`).join('')}</div><p>${note}</p>`
}
export function refreshCalculator() {
  if(current<0)return
  const f=values(),p=price,k=current
  if (k===7)showLink(f)
  if (k!==1 && k!==7)exampleNotes(k)
  const valid=f.every(x=>x.validity.valid)
  const asrLines=k===1?showASR(f,valid):null
  if (!valid) {
    $('#result').textContent=f.some(x=>x.required&&x.value==='')?'填入用量后试算，空白不作零处理。':'请核对输入。比例不超过 100%，数量和单价不能为负。'
    return
  }
  const [a,b,c,d,e,h,g,t]=f.map(x=>x.valueAsNumber)
  const pair=usage=>[model(p,usage),model(p,usage,true)]
  switch(k) {
    case 0:{
      const [reply,peakReply]=pair({miss:a,hit:b,output:c})
      const [summary,peakSummary]=pair({miss:e,hit:h,output:g})
      const web=d*p.A05+t*p.A06
      result([['空闲时段',reply+summary+web],['高峰时段',peakReply+peakSummary+web],['空闲 · 主回复',reply],
        ['空闲 · 摘要',summary],['搜索和读取网页',web],['暂定每轮',p.A01]],'每轮主回复与摘要合计。未含其他检索、图片或存储。')
      break
    }
    case 1: result(asrLines,'按累计时长折算。场景算力与预算只作对照，单独启停按整条录音理解。');break
    case 2: result([['文档解析算力',p.docPage*a*100/b],['当前每页满载成本',p.docPage]],'按页数与有效负载率折算。');break
    case 3:{
      const id=choices.otherPrice
      const total=p[id]==null?null:p[id]*a+b
      result([['所填项目合计',priced(id,total)],['每'+rates[id].unit,priced(id,p[id])],
        ...(rates[id].currency==='USD'&&total!=null?[['折合人民币',total*p.fx]]:[])],'同币种计算。尚未确认的单价请留空。')
      break
    }
    case 4:{
      if (b>a){$('#result').textContent='命中缓存的用量不能超过全部输入。';return}
      const [low,high]=pair({hit:b,miss:a-b,output:c}),audio=recording(p,d,0)
      result([['空闲 · 生成一份',low],['高峰 · 生成一份',high],['转写预算',audio],['含转写 · 空闲',audio+low],
        ['含转写 · 高峰',audio+high],['两项暂定预算',audio+p.C02]],'两项合计使用同一时段的模型估算，未含自动标题等。')
      break
    }
    case 5: result([['两项合计',recording(p,a,b)],['语音转写',recording(p,a,0)],['智能纲要',p.C02*b]],'仅含转写与新生成的纲要。');break
    case 6:{
      const n=a*b,hit=n*c*e/100
      const [low,high]=pair({hit,miss:n*c-hit,output:n*d}),[base,peak]=pair({miss:n*c,output:n*d})
      result([['空闲时段',low],['高峰时段',high],['零命中 · 空闲',base],['零命中 · 高峰',peak],
        ['暂定完整流程',p.D02],['实测均值',scenes.deep.avg]],fmt(n)+' 次请求。模型费按假设用量试算，和实测均价分开。')
      break
    }
    case 7:{
      const missing=[]
      if(!Number.isFinite(c))missing.push('接口')
      if(!Number.isFinite(d))missing.push('转码、索引等')
      result([[missing.length?'已知小计 · 仍有待核项':'所填项目合计',recording(p,a,b)+(c||0)+(d||0)],
        ['转写',recording(p,a,0)],['纲要',p.C02*b],['平台接口',c],['其他处理',d]],
      missing.length?'尚未计入'+missing.join('和')+'费用。':'长期保留的原件按 GB 和时长另计。')
      break
    }
    case 8:{
      const storage=choices.storagePrice==='ossPack'?p.ossPack/2048:p[choices.storagePrice]
      const disk=a*b*storage/30,req=d*p.ossWrite+e*p.ossRead,transfer=p[choices.transferPrice]
      const flow=c===0?0:!Number.isFinite(c)||transfer==null?null:c*transfer
      result([[flow==null?'已知小计 · 未含出网':'已填费用合计',disk+req+(flow??0)],['对象存储',disk],['读写请求',req],['实际出网',flow]],
        flow==null?'填入出网量和单价后可一并计算。':'流量已包含时填 0。数据库另计。')
      break
    }
    case 9: result([['模型费用合计',ragFee(p,a+b,c)],['正文向量',a*p.C06/1e6],['查询向量',b*p.C06/1e6],
      ['候选重排',c*p.rerank/1e6]],'按实际输入计量，向量库运行费用另算。');break
    case 10:{
      const bills=[p.H03,p.manticore,p.pg,p.redis].filter(Number.isFinite)
      const total=bills.length?bills.reduce((s,v)=>s+v,0):null
      result([[bills.length===4?'每人每月':'已知部分 · 每人每月',total==null?null:total/a],['已填月费',total],['仅按规格试算',b*p.cu+c*p.dbStorage]],
        '已填 '+bills.length+' / 4 项。向量库规格试算仅供对照，未重复加入月费。')
      break
    }
  }
}
export function setupCalculator() {
  $('#inputs').oninput=e=>{
    if (!e.target.hasAttribute('data-amount'))return
    if (current===7 && e.target.dataset.amount==='2' && choices.providerCost!==''){
      choices.providerCost=''
      editors()
    }
    remember();refreshCalculator()
  }
  $('#inputs').onchange=e=>{
    const el=e.target
    if(!Object.hasOwn(choices,el.id))return
    choices[el.id]=el.value
    if (el.id==='providerCost'&&el.value==='')values()[2].value=''
    if (el.id!=='scene')editors()
    refreshCalculator();remember()
  }
  $('#calc').addEventListener('click',e=>{
    const button=e.target.closest('button')
    if(!button)return
    const d=button.dataset, f=values()
    if(button.id==='restoreUsage'){calculator(current,true);return}
    if('conversation'in d){
      const n=Number(d.conversation)
      ;[2808+204*(n-1),0,979,0,125+238*n,0,241,0].forEach((v,i)=>{f[i].value=v})
      $('#inputs h3').textContent='AI 对话 · 第 '+n+' 轮'
    }else if('hit'in d)f[4].value=d.hit
    else if('mins'in d)f[0].value=d.mins
    else if('scene'in d){
      choices.scene=d.scene;$('#scene').value=d.scene;$('#scene').scrollIntoView({block:'center'})
    }else if('supplier'in d){
      choices.providerCost=d.supplier;editors();$('#providerCost').scrollIntoView({block:'center'})
    }else return
    refreshCalculator();remember()
  })
}

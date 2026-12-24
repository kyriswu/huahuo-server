/* global document, location, localStorage, URL, Blob, structuredClone, setTimeout, clearTimeout */
'use strict'
const $=s=>document.querySelector(s)
const esc=v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const paths={
 coins:'M3 7c0-4 14-4 14 0s-14 4-14 0Zm0 0v5c0 2 4 3 7 3m7-8v2M3 12v4c0 2 3 3 6 3m13-3a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM17 14v4',
 tune:'M3 7h6m4 0h8M3 17h10m4 0h4M9 4v6m8 4v6',
 check:'m4.5 12 5 5 10-10',arrow:'M4 12h16m-6-6 6 6-6 6',go:'m9 6 6 6-6 6',close:'M6 6l12 12M18 6 6 18',
 pen:'M15 5l4 4M5 15l11.8-11.8a1.7 1.7 0 0 1 2.4 0l1.6 1.6a1.7 1.7 0 0 1 0 2.4L9 19l-5 1z',
 info:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v5m0-9v.35',wave:'M3 9v6m4-9v12m5-15v18m5-15v12m4-9v6',
 spark:'M10 3Q10 12 2 13q8 1 8 9 1-8 9-9Q11 12 10 3ZM19 2v6m-3-3h6',
 user:'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 7 0 0 1 16 0',
 film:'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM10 9l5 3-5 3z',
 globe:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2C6 7 6 17 12 22 18 17 18 7 12 2Z',
 up:'M6 18 18 6M8 6h10v10'
}
const icon=k=>'<svg aria-hidden="true" class="icon glyph-'+k+'" viewBox="0 0 24 24"><path d="'+paths[k]+'"/></svg>'
document.querySelectorAll('[data-icon]').forEach(i=>i.outerHTML=icon(i.dataset.icon))
function soundRibbon(){
 let a=''
 for(let i=0;i<37;i++){
   let f=i/36
   a+='<path d="M-40 '+(154+140*f)+' C 140 '+(-19+185*f)+' 265 '+(363-157*f)+' 545 '+(137+72*f)+' S 865 '+(290-178*f)+' 1060 '+(128+128*f)+' S 1330 '+(32+240*f)+' 1490 '+(190-81*f)+'"/>'
 }
 $('.wave').innerHTML='<svg width="100%" height="100%" viewBox="0 0 1440 364" preserveAspectRatio="none"><defs><linearGradient id="audio"><stop stop-color="#50997e" stop-opacity=".22"/><stop offset=".34" stop-color="#81ab98" stop-opacity="0"/><stop offset=".67" stop-color="#c59254" stop-opacity="0"/><stop offset="1" stop-color="#c59254" stop-opacity=".25"/></linearGradient></defs><g fill="none" stroke="url(#audio)" stroke-width=".76">'+a+'</g></svg>'
}
let serial=0
function art(t){
 const id='plate'+(++serial),[dark,mid,light]=[['#667986','#a0b1c1','#e0edfb'],['#007351','#52bc98','#aaf9ce'],['#b35a12','#eca14a','#ffdf98']][t]
 const ref=n=>'url(#'+id+n+')'
 function gradient(n,arr,y='0'){
   return '<linearGradient id="'+id+n+'" x1="0" y1="0" x2="1" y2="'+y+'">'+arr.map(([at,col,o=1])=>'<stop offset="'+at+'" stop-color="'+col+'" stop-opacity="'+o+'"/>').join('')+'</linearGradient>'
 }
 const rim='M11 51 Q7 47 13 43 L57 18 Q64 14 71 18 L112 39 Q123 45 112 51 L71 76 Q64 80 56 76 Z'
 const bottom='M9.6 47 L9.6 54 Q9 58 15 61 L57 84 Q64 88 71 84 L113 59 Q118 56 117.5 52 L117.5 45 L66 72 Z'
 let html='<svg class="art" aria-hidden="true" viewBox="0 0 130 130"><defs>'+
 gradient('a',[[0,dark],[.02,'white'],[.05,mid],[.19,light],[.28,'white'],[.46,mid],[.5,'white'],[.53,dark],[.73,mid],[.89,light],[.97,dark],[1,mid]])+
 gradient('b',[[0,'white',.94],[.28,light,.96],[.51,mid,.86],[.75,light,.96],[.97,'white',.8]],'.72')+
 gradient('c',[[0,dark,.75],[.07,'white'],[.36,'white',.68],[.55,mid],[.74,dark,.55],[.95,'white'],[1,mid]],'1')+
 gradient('d',[[0,'white',.1],[.3,'white',.88],[.68,'white',.05],[.93,'white',.62]],'.5')+
 '<filter id="'+id+'blur" x="-50%" y="-80%" width="200%" height="260%"><feGaussianBlur stdDeviation="6"/></filter></defs>'+
 '<g transform="translate(1 '+(16-8*t)+') rotate(-9 65 65)"><ellipse filter="'+ref('blur')+'" cx="63" cy="'+(84+16*t)+'" rx="36" ry="9" fill="'+dark+'" opacity=".2"/>'
 for(let j=t;j>=0;j--){
   html+='<g transform="translate(0 '+(16*j)+')"><path d="'+bottom+'" fill="'+ref('a')+'" stroke="'+dark+'" stroke-opacity=".59" stroke-width=".6"/>'+
    '<path d="'+rim+'" stroke="'+ref('c')+'" stroke-width="1.4" fill="'+ref('b')+'"/>'+
    '<path d="'+rim+'" fill="none" stroke="white" stroke-width="1" opacity=".8" transform="translate(3 2) scale(.95)"/>'+
    '<path d="M19 48Q17 46 22 43L58 22Q63 20 68 22L106 42Q112 45 106 48L70 70Q64 74 58 71Z" fill="'+ref('d')+'" stroke="'+mid+'" stroke-opacity=".5"/>'+
    '<path d="M12 54L58 80Q64 83 70 80L115 53" stroke="white" stroke-width="1" opacity=".72" fill="none"/></g>'
 }
 let sound=[9,20,33,15,25,11].map((h,i)=>'<path d="M'+(i*7-18)+' '+(-h/2)+'v'+h+'"/>').join('')
 return html+'<g transform="translate(64 47) matrix(.94 -.53 .96 .50 0 0)" stroke-linecap="round" fill="none"><g stroke="'+dark+'" stroke-width="4.3" opacity=".49" transform="translate(-1 1)">'+sound+'</g><g stroke="white" stroke-width="3.8">'+sound+'</g></g></g></svg>'
}
const periods=['包月','包年','连续包月','连续包年'], tiers=['FREE','PRO','MAX']
const features=[
 ['voice','语音转写','把录音或视频中的声音转成逐字稿。音轨转写与视频画面分析分别计算。',['每月限时长','建议可用','建议可用']],
 ['outline','智能纲要','自动整理录音重点。免费方案按表中次数计算，重新生成如何计次待定。',['每月限时长','建议可用','建议可用']],
 ['speaker','声纹录入与识别','在多人录音中标出不同说话人。各档名额见下表，包含本人。到期后保留记录，续费恢复。',['不开放','最多 5 人','最多 5 人']],
 ['chat','AI 对话','在首页、资产和选题中向 AI 提问。哪些对话计入轮数、用完后如何处理还没定。',['每月限轮数','建议可用','建议可用']],
 ['polish','AI 润色','让 AI 帮你修改选中的文字或整篇稿件。重新生成是否另计一次待定。',['每月限次数','建议可用','建议可用']],
 ['insight','深度洞察','从一份资产里发现值得继续思考的问题和创作角度。由用户主动发起。',['每月限次数','建议可用','建议可用']],
 ['position','深度定位','与 AI 聊清你的经历、业务和受众，生成定位报告。免费账号可以做，具体限制方式待定。',['限量使用','建议可用','建议可用']],
 ['twin','数字孪生 · 本人信息蒸馏','从标为「本人真实信息」的资产中，提取你的经历、观点和方法。FREE 不支持蒸馏，仍可做深度定位。',['不开放','建议可用','建议可用']],
 ['series','内容供给裂变','用同一个选题面向不同受众、从不同角度生成一组稿件。',['待定','可用','可用']],
 ['video','视频画面分析','分析视频中的画面、镜头与拍法。只转写声音时，无需使用画面分析。',['待定','可用','可用']],
 ['image','AI 生图','根据描述生成图片。自由创作里的「配图」提供拍摄文字建议，和生成图片分开。',['待定','可用','可用']],
 ['news','浏览行业动态','从外部世界跟进行业变化，阅读原文、继续提问或保存到资产。当前仅提供行业动态。',['待定','待定','待定']],
 ['learn','行业动态自动学习','系统结合关注领域和定位学习行业动态。适用等级见下表，具体学习范围和频率待定。',['待定','待定','待定']]
]
const groups=[['wave','录音与整理',0,3],['spark','AI 对话与写作',3,7],['user','定位与数字孪生',7,9],['film','内容与视觉创作',9,12],['globe','外部世界',12,14]]
const brief=[
 [['voice','语音转写'],['outline','智能纲要'],['chat','AI 对话'],['polish','AI 润色'],['insight','深度洞察'],['position','深度定位']],
 [['speaker','声纹识别'],['series','内容供给裂变'],['video','视频画面分析'],['image','AI 生图'],['twin','本人信息蒸馏'],['position','深度定位']],
 [['speaker','声纹识别'],['series','内容供给裂变'],['video','视频画面分析'],['image','AI 生图'],['twin','本人信息蒸馏'],['position','深度定位']]
]
const orig={names:['免费版','普通会员','高级会员'],desc:['随手记录，整理日常灵感','把录音和灵感变成作品','面向高频创作与系列内容'],prices:[[],['','','',''],['','','','']],rights:Object.fromEntries(features.map(f=>[f[0],f[3]]))}
// 保留旧版读取入口。新版编辑写入独立版本，恢复初始值回到已填写的方案。
const oldKey='huahuo.price.v1.'+location.pathname.replace(/\/$/,'')+JSON.stringify(orig)
const agentLabels=['IP 人设','获客引流','Vlog 设计','深度定位','语言风格','选题与内容来源','专项处理','视频分析']
const agentRightsName=agentLabels.length+' 个内容创作智能体'
features.splice(4,0,['agents',agentRightsName,'在 AI 聊天里说出你想完成的创作任务，花火会调用对应的智能体，结果回到原会话。所有等级都能调用，每次由一个智能体处理。具体任务按对应功能的权限和用量结算。',['✅','✅','✅']])
for(const cardRows of brief)cardRows.unshift(['agents',agentRightsName])
const initial=JSON.parse($('#initial').textContent)
const key='huahuo.price.v2.'+location.pathname.replace(/\/$/,'')+JSON.stringify(initial)
let config=structuredClone(initial),period=3,current=0,chosen=1,timer
function isPlan(x){return x&&Array.isArray(x.rights?.voice)&&x.prices?.[2]?.length===4&&x.names?.length===3}
try{
 const saved=JSON.parse(localStorage.getItem(key))
 if(isPlan(saved))config=saved
 else if(!document.documentElement.hasAttribute('data-standalone')){
   const previous=JSON.parse(localStorage.getItem(oldKey))
   if(isPlan(previous)){
     const base=structuredClone(orig)
     const hasCustomValues=['names','desc','prices','rights'].some(k=>JSON.stringify(previous[k])!==JSON.stringify(base[k]))||
        previous.credits?.some(x=>x!=='')||previous.grants?.some(x=>x!=='待定')||Object.values(previous.rates||{}).some(r=>r.values.some(v=>v!==''))
     if(hasCustomValues)config=previous
   }
 }
}catch{ /* Storage unavailable. Keep the in-memory defaults. */ }
const rateUnits=['分钟','分钟','次','轮','次','次','次','份','次','篇','分钟','张','条','条']
const modes=['待定','每月发放','一次发放','按购买周期']
function withCredits(data){
 data.rights.agents??=['✅','✅','✅']
 // 沿用原方案的存储键，给旧草稿补齐四个加购档位。用户主动清空的值按空白保存。
 data.packs=[200,1000,5000,10000].map((size,i)=>({
  size:data.packs?.[i]?.size??String(size),
  price:data.packs?.[i]?.price??''
 }))
 data.credits??=['','','']
 data.grants??=['待定','待定','待定']
 data.rates??=Object.fromEntries(features.map(([k],i)=>[k,{unit:rateUnits[i],values:['','','']}]))
 data.rates.agents??={unit:'次',values:['','','']}
 return data
}
withCredits(config)
withCredits(initial)
const fmt=n=>Number(n).toLocaleString('zh-CN',{maximumFractionDigits:2})
function points(t){
 const raw=config.credits[t]
 return raw===''?'待定':fmt(raw)+' 积分'
}
function grantPeriod(t){
 if(config.credits[t]==='0')return '不发放'
 return config.grants[t]
}
function grantLabel(t){
 const mode=grantPeriod(t)
 return mode==='每月发放'?'每月积分':mode==='一次发放'?'一次发放':mode==='按购买周期'?'每期积分':'套餐积分'
}
function grantSummary(t){
 const mode=grantPeriod(t)
 if(mode==='不发放')return '0 积分'
 if(mode==='待定')return config.credits[t]===''?'待定':points(t)+' · 周期待定'
 return points(t)+' · '+mode
}
function grantCard(t){
 return '<button class="grant" data-edit="grant'+t+'" aria-label="设置 '+tiers[t]+' 套餐积分，'+esc(grantSummary(t))+'">'+icon('coins')+'<span>'+esc(grantLabel(t))+'</span><b class="'+(config.credits[t]===''?'ptsPending':'')+'">'+points(t)+'</b>'+icon('pen')+'</button>'
}
function grantCompare(){
 let body=''
 for(const [name,fn] of [['套餐积分',points],['发放周期',grantPeriod]]){
  const all=tiers.map((_,t)=>fn(t))
  if($('#diff').checked&&new Set(all).size<2)continue
  body+='<tr><th scope="row"><button class="cellbtn" data-edit="grant0">'+name+icon('pen')+'</button></th>'+all.map((v,t)=>'<td><button aria-label="'+tiers[t]+name+' '+esc(v)+'" data-edit="grant'+t+'" class="cellbtn"><span class="'+(v==='待定'?'pending':name==='套餐积分'?'pointsvalue':'')+'">'+esc(v)+'</span></button></td>').join('')+'</tr>'
 }
 body+=topRow()
 return body?'<tbody><tr class="group"><th scope="rowgroup" colspan="4">'+icon('coins')+'积分权益</th></tr>'+body+'</tbody>':''
}
function blocked(v){return /^(不开放|不可用|不支持|未开放|关闭|无|否|—|×|❌)/.test(v.trim())}
function pending(v){return /^(待定|待确认|未定)/.test(v.trim())}
function rate(k,t){
 const v=config.rights[k][t],r=config.rates[k]
 if(blocked(v)||pending(v))return ''
 const raw=r.values[t]
 return raw===''?'':Number(raw)===0?'不扣积分':fmt(raw)+' 积分 / '+esc(r.unit)
}
function costCell(k,v,t){
 const hint=rate(k,t)
 return '<span class="billcell">'+value(v)+(hint?'<small>'+hint+'</small>':'')+'</span>'
}
function estimate(k){
 const {values,unit}=config.rates[k]
 const tested=values.some((x,t)=>rate(k,t)&&Number(x)>0)
 if(!tested)return ''
 return '<div class="calc"><label>积分试算<input id="quantity" aria-label="试算用量" type="number" min="1" max="999999" step="1" value="1" inputmode="numeric">'+esc(unit)+'</label><output id="estimate" aria-live="polite"></output><p>仅按所填费率估算。仍受套餐权限与功能用量上限限制。</p></div>'
}
function bindEstimate(k){
 const qty=$('#quantity')
 if(!qty)return
 function update(){
  const count=qty.valueAsNumber
  if(!qty.validity.valid||!count){$('#estimate').textContent='请输入 1 到 999999 的整数。';return}
  $('#estimate').textContent=tiers.map((name,t)=>{
    if(!rate(k,t))return ''
    const cents=Math.round(Number(config.rates[k].values[t])*100)*count
    return name+' 需 '+fmt(cents/100)+' 积分'
  }).filter(Boolean).join('　·　')
 }
 qty.oninput=update;update()
}

const unit=()=>period%2?'年':'月'
const auto=()=>period>1
const amount=t=>t?config.prices[t][period]:'0'
const money=x=>x===''?'待定':'¥'+Number(x).toLocaleString('zh-CN',{maximumFractionDigits:2})
const billing=t=>{
 if(!t)return '无需付费，按月享受免费额度'
 const x=amount(t)
 const explain=auto()?'每'+unit()+'自动续费':'到期不自动续费'
 if(period===2)return '每月自动续费，按月扣款'
 return (period%2?(x!==''?'约 '+money(Number(x)/12)+' / 月':'一次支付全年费用')+'，':'购买 1 个月，')+explain
}
function cycles(){
 return '<div class="cycle" role="group" aria-label="选择计费周期">'+periods.map((p,i)=>'<button type="button" data-period="'+i+'" aria-pressed="'+(i===period)+'">'+p+'</button>').join('')+'</div>'
}

// 演示余额单独存放，不能改变所选套餐配置。
let balance=null
let selectedPack=0
function packChoices(){
 return '<div class="bundles" role="group" aria-label="选择加购积分档位">'+config.packs.map(({size,price},i)=>{
  const label=size===''?'第 '+(i+1)+' 档':fmt(size)+' 积分'
  const amount=size===''?'积分待定':price===''?'价格待定':money(price)
  return '<button type="button" class="bundle" data-bundle="'+i+'" aria-pressed="'+(selectedPack===i)+'"><b>'+label+'</b><span>'+amount+'</span>'+icon('check')+'</button>'
 }).join('')+'</div>'
}
function topBar(){
 const h=current?tiers[current]+' · 可用 '+fmt(balance)+' 积分':'额外购买积分'
 const info=current?'加购只增加积分余额，当前会员权益不变。':'PRO、MAX 用完积分可加购，权益不变。'
 $('#extra').innerHTML='<div class="topbar"><div class="topintro"><span class="coinmark">'+icon('coins')+'</span><div><h3>'+h+'</h3><p>'+info+'</p></div></div>'+packChoices()+'<button class="edit" data-refill>加购积分'+icon('arrow')+'</button></div>'
}
function topRow(){
 return '<tr><th scope="row"><button class="cellbtn" data-refill>额外购买积分'+icon('info')+'</button></th>'+tiers.map((name,t)=>'<td><button class="cellbtn" aria-label="'+name+' 加购积分" data-refill="'+t+'">'+(t?'<span class="yes">用完可加购</span>':'<span class="pending">待定</span>')+'</button></td>').join('')+'</tr>'
}
function refillEditor(){
 const rows=config.packs.map(({size,price},i)=>{
  const label='第 '+(i+1)+' 档'
  return '<span>'+label+'</span>'+numeric('kitSize'+i,label+'加购积分数量',size,true)+numeric('kitPrice'+i,label+'加购价格（元）',price)
 }).join('')
 return '<h3>额外购买积分</h3><p class="desc2">四档积分和价格可分别调整，留空表示待定。加购只增加可用余额，会员权益和每期套餐积分不变。</p><div class="kit"><b>档位</b><b>加购积分</b><b>价格（元）</b>'+rows+'</div>'
}
function membershipBalance(){
 return '<div class="balance"><span class="coinmark">'+icon('coins')+'</span><div><span>当前可用积分</span><b>'+fmt(balance)+'</b></div><strong>'+tiers[current]+'</strong></div>'
}
function openRefill(preview=''){
 const title=head('refill','加购积分')+'<div class="modalbody">'
 const end='<p class="footnote">本地演示，不会实际扣款或产生订阅。</p></div>'
 if(!current){
   let choices=[1,2]
   if(preview==='1'||preview==='2')choices=[Number(preview)]
   pop('refill',title+'<p class="detail">你当前是 FREE，免费账号能否购买积分还未确定。已订阅 PRO 或 MAX 的用户用完积分后，可以直接加购。</p><div class="more"><div class="line"><span>加购后增加</span><b>可用积分</b></div><div class="line"><span>保持不变</span><span>会员等级、功能权限、套餐积分</span></div></div><p class="detail">选择一个积分已用完的会员，预览加购流程。</p><div class="actions">'+choices.map(t=>'<button class="cta t'+t+'" data-empty="'+t+'">模拟 '+tiers[t]+' 加购</button>').join('')+'</div>'+end)
   return
 }
 const explain='<p class="detail">加购后仍是 '+tiers[current]+'，可使用的功能和套餐原有的 '+esc(points(current))+' 不变。</p>'
 if(balance>0){
   pop('refill',title+membershipBalance()+explain+'<div class="actions"><button class="cta" data-empty="'+current+'">模拟积分用完，查看加购</button></div>'+end)
   return
 }
 const who=current
 pop('refill',title+membershipBalance()+'<form id="recharge"><h3>选择积分包</h3>'+packChoices()+'<div class="line"><span>加购后可用</span><b id="afterTop" aria-live="polite"></b></div><div class="line"><span>会员等级</span><b>'+tiers[current]+' · 保持不变</b></div><div class="line"><span>套餐原有积分</span><span>'+esc(grantSummary(current))+'</span></div><div class="total topcost"><span>本次支付</span><strong id="payTop" aria-live="polite"></strong></div><button type="submit" class="cta" id="goTop">确认模拟加购</button></form>'+end)
 refreshQuote()
 $('#recharge').onsubmit=e=>{
  e.preventDefault()
  if(!current||current!==who||balance!==0)return
  const n=refreshQuote()
  if(!n)return
  balance+=n;topBar()
  pop('refill',head('refill','模拟加购成功')+'<div class="modalbody">'+membershipBalance()+'<p class="detail">已增加 '+fmt(n)+' 积分。你的 '+tiers[current]+' 会员权益和套餐积分不变，本次未扣款。</p><div class="actions"><button class="cta" data-close>完成</button></div></div>')
  $('#refill .cta').focus()
 }
}

function refreshQuote(){
 const {size,price}=config.packs[selectedPack]
 const n=Number(size),valid=Number.isSafeInteger(n)&&n>0
 $('#goTop').disabled=!valid
 $('#afterTop').textContent=valid?fmt(balance+n)+' 积分':'请先在积分设置中填写数量'
 $('#payTop').textContent=price===''?'价格待定':money(price)
 return valid?n:0
}
function card(t){
 const x=amount(t)
 const show=x===''?'<strong class="empty">待定</strong>':'<span class="symbol">¥</span><strong class="'+(x.length>5?'long':'')+'">'+money(x).slice(1)+'</strong>'
 let mains=brief[t].map(([k,n])=>{
   let v=config.rights[k][t],hint=['可用','✅'].includes(v)?'':' · '+v
   let state=blocked(v)||pending(v)||v==='建议可用'
   return '<li><button class="'+(state?'off':'')+'" data-row="'+k+'">'+icon(state?'info':'check')+'<span>'+n+esc(hint)+'</span>'+icon('go')+'</button></li>'
 }).join('')
 return '<article class="plan t'+t+'">'+art(t)+'<div class="titleline"><h2>'+tiers[t]+'</h2><span>'+esc(config.names[t])+'</span></div>'+
 '<p class="sub">'+esc(config.desc[t])+'</p><div class="price">'+show+(t?'<small>/ '+unit()+'</small><button class="mini" data-edit="'+t+'" aria-label="填写 '+tiers[t]+' '+periods[period]+'价格">'+icon('pen')+'</button>':'<small>免费使用</small>')+'</div><p class="billing">'+billing(t)+'</p>'+
 '<button class="cta" data-plan="'+t+'" aria-label="'+(t===current?'查看当前方案 ':t?'购买 ':'查看 ')+tiers[t]+'">'+(t===current?'当前方案':t?'立即购买'+icon('arrow'):'查看免费方案')+'</button>'+grantCard(t)+'<ul class="features">'+mains+'</ul></article>'
}
function value(v){
 if(v==='可用')return '<span class="yes">'+icon('check')+' 可用</span>'
 return '<span class="'+(['建议可用','待定'].includes(v)?'pending':v==='不开放'?'muted':'')+'">'+esc(v)+'</span>'
}
function comparison(){
 let body=grantCompare()
 for(let [ic,label,start,end] of groups){
   let rows=''
   for(let [k,n] of features.slice(start,end)){
     let vals=config.rights[k]
     if($('#diff').checked&&new Set(vals.map((v,t)=>v+rate(k,t))).size<2)continue
     rows+='<tr><th scope="row"><button class="cellbtn" data-row="'+k+'">'+n+icon('info')+'</button></th>'+vals.map((v,t)=>'<td><button aria-label="'+esc(n+' '+tiers[t]+' '+v+(rate(k,t)?' '+rate(k,t):''))+'" class="cellbtn" data-row="'+k+'">'+costCell(k,v,t)+'</button></td>').join('')+'</tr>'
   }
   if(rows)body+='<tbody><tr class="group"><th scope="rowgroup" colspan="4">'+icon(ic)+label+'</th></tr>'+rows+'</tbody>'
 }
 const heads=tiers.map((name,t)=>'<th class="t'+t+'" scope="col"><button class="headpick" data-plan="'+t+'"><span class="tname">'+name+(t?icon('up'):'')+'</span><small>'+(t?money(amount(t))+' / '+unit():'免费')+'</small></button></th>').join('')
 $('#table').innerHTML='<table><caption>花火会员权益</caption><thead><tr><th scope="col">功能权益<small>'+periods[period]+'</small></th>'+heads+'</tr></thead>'+(body||'<tbody><tr><td colspan="4">三档权益和积分设置相同</td></tr></tbody>')+'</table>'
}
function render(){
 $('#period').innerHTML=cycles()
 $('#cards').innerHTML=tiers.map((_,t)=>card(t)).join('')
 topBar()
 $('#resetDemo').hidden=current===0
 $('#status').textContent=current?'模拟中 · '+tiers[current]:'方案预览'
 comparison()
}
function head(id,title){
 return '<div class="modalhead"><h2 id="'+id+'title">'+esc(title)+'</h2><button class="close" aria-label="关闭" data-close>'+icon('close')+'</button></div>'
}
function pop(id,html){
 const el=$('#'+id)
 el.innerHTML=html
 if(!el.open){el.showModal();el.scrollTop=0}
}
function tip(text){
 clearTimeout(timer);$('#msg').textContent=text
 timer=setTimeout(()=>$('#msg').textContent='',3200)
}
function showRow(k){
 const [,n,desc]=features.find(a=>a[0]===k)
 const vals=config.rights[k]
 const roster=k==='agents'?'<ul class="crew">'+agentLabels.map(name=>'<li>'+name+'</li>').join('')+'</ul>':''
 const buttons=k==='agents'?[]:[1,2].filter(t=>!pending(vals[t])&&!blocked(vals[t])&&vals[t]!=='建议可用'&&current!==t)
 const lines=vals.map((v,t)=>{
   let price=blocked(v)?'无使用权限':pending(v)?'权限待定':rate(k,t)||'扣分待定'
   return '<div class="line costrow t'+t+'"><strong>'+tiers[t]+'</strong>'+value(v)+'<span class="cost">'+price+'</span></div>'
 }).join('')
 pop('detail',head('detail',n)+'<div class="modalbody"><p class="detail">'+desc+'</p>'+roster+'<div class="more">'+lines+'</div>'+estimate(k)+
 '<div class="line"><button class="linkbtn" data-edit="'+k+'">编辑此项权益</button><button class="linkbtn" data-edit="fee'+k+'">设置积分消耗</button></div>'+
 (buttons.length?'<div class="actions">'+buttons.map(t=>'<button data-plan="'+t+'" class="cta t'+t+'">购买 '+tiers[t]+'</button>').join('')+'</div>':'')+'</div>')
 bindEstimate(k)
}
function order(t){
 chosen=t
 const name=tiers[t]+' · '+config.names[t],x=amount(t)
 let panel='<div class="orderhead t'+t+'">'+art(t)+'<h3>'+tiers[t]+'</h3><p class="detail">'+esc(config.names[t])+'</p></div>'
 const terms='<div class="creditline"><span>套餐积分</span><strong>'+esc(grantSummary(t))+'</strong></div>'
 if(!t||t===current){
  pop('order',head('order',t===current?'当前方案':'免费方案')+'<div class="modalbody">'+panel+terms+(t===current&&current?'<div class="line"><span>可用 '+fmt(balance)+' 积分</span><button class="linkbtn" data-refill>加购积分</button></div>':'')+'<div class="more">'+brief[t].map(([k,n])=>'<div class="line"><span>'+n+'</span>'+value(config.rights[k][t])+'</div>').join('')+'</div><button class="cta" data-compare>对比全部权益</button></div>')
  return
 }
 const renew=auto()?'每'+unit()+'自动续费'+(x===''?'，价格待定':' '+money(x)):'到期不自动续费'
 pop('order',head('order','确认购买')+'<div class="modalbody">'+panel+cycles()+terms+
 '<div class="more"><div class="line"><span>购买方案</span><span>'+esc(name)+'</span></div><div class="line"><span>计费周期</span><span>'+periods[period]+' · 1 '+(period%2?'年':'个月')+'</span></div><div class="line"><span>续费方式</span><span>'+renew+'</span></div>'+
 (period%2&&x!==''?'<div class="line"><span>折合每月</span><span>约 '+money(x/12)+'</span></div>':'')+'</div>'+
 '<div class="total"><span>本次支付</span><strong>'+money(x)+'</strong></div><div class="actions"><button class="cta t'+t+'" data-pay>模拟开通 '+tiers[t]+'</button></div><p class="footnote">仅作流程演示，不会扣款或创建真实订阅。</p></div>')
}
function summary(n){
 return '<div class="editgrid'+(n==='套餐'?'':' head')+'"><b>'+n+'</b>'+tiers.map(l=>'<b>'+l+'</b>').join('')+'</div>'
}
function field(id,label,v,max=16,extra=''){
 if(id.startsWith('desc')||id.startsWith('r'))return '<textarea rows="1" maxlength="'+max+'" id="'+id+'" aria-label="'+esc(label)+'" required>'+esc(v)+'</textarea>'
 return '<input autocomplete="off" maxlength="'+max+'" aria-label="'+esc(label)+'" id="'+id+'" value="'+esc(v)+'" '+extra+'>'
}
function dropdown(id,label,choices,selected){
 return '<select id="'+id+'" aria-label="'+esc(label)+'">'+choices.map(x=>'<option'+(x===selected?' selected':'')+'>'+esc(x)+'</option>').join('')+'</select>'
}
function numeric(id,label,v,integer=false){
 return field(id,label,v,12,'type="number" step="'+(integer?'1':'0.01')+'" inputmode="'+(integer?'numeric':'decimal')+'" min="0" max="99999999" placeholder="待定"')
}
function creditsEditor(){
 const grants=tiers.map((name,t)=>'<div class="editgrid t'+t+'"><b>'+name+'</b>'+numeric('credit'+t,name+'套餐积分',config.credits[t],true)+dropdown('grantMode'+t,name+'积分发放周期',t?modes:modes.slice(0,3),config.grants[t])+'</div>').join('')
 const rows=features.map(([k,n])=>{
  const r=config.rates[k]
  let select=dropdown('unit'+k,n+'计量单位',['分钟','小时','轮','次','份','篇','张','条','千字'].map(u=>'每'+u),'每'+r.unit)
  return '<div class="editgrid rategrid"><div><span>'+n+'</span>'+select+'</div>'+tiers.map((name,t)=>numeric('fee'+k+t,name+n+'费率',r.values[t])).join('')+'</div>'
 }).join('')
 return '<h3>各档套餐包含的积分</h3><p class="desc2">空白表示待定，填 0 表示不发放。购买周期与积分发放周期分开设置。</p><div class="grantgrid"><div class="editgrid"><b>等级</b><b>积分数量</b><b>发放周期</b></div>'+grants+'</div>'+refillEditor()+
 '<h3>每项功能怎么扣积分</h3><p class="desc2">先选计量单位，再填写每单位消耗的积分。填 0 表示不扣分，留空表示待定。灰色格子需先在「功能权限」中开放该项。</p>'+summary('功能 / 单位')+rows
}
function syncFees(){
 for(let t=0;t<3;t++){
  const grant=$('#grantMode'+t),credits=$('#credit'+t).value
  grant.disabled=credits!==''&&Number(credits)===0
  if(grant.disabled){grant.dataset.previous=grant.dataset.previous||grant.value;grant.value='待定'}
  else if(grant.dataset.previous){grant.value=grant.dataset.previous;delete grant.dataset.previous}
  for(const [k] of features){
   const field=$('#fee'+k+t),v=$('#r'+k+t).value.trim()
   const disable=blocked(v)||pending(v)||!v
   if(disable&&!field.disabled){field.dataset.staged=field.value;field.value=''}
   if(!disable&&field.disabled){field.value=field.dataset.staged||''}
   field.disabled=disable
   field.placeholder=disable?(blocked(v)?'不开放':'权限待定'):'待定'
  }
 }
}
function pane(which){
 const owner=$('#editor')
 owner.querySelectorAll('[data-pane]').forEach(el=>el.hidden=el.dataset.pane!==which)
 owner.querySelectorAll('[data-part]').forEach(el=>el.setAttribute('aria-pressed',String(el.dataset.part===which)))
 owner.scrollTop=0
}
function creditReadout(data){
 const readNumber=id=>$(id).value===''?'':String(Number($(id).value))
 data.packs=data.packs.map((_,i)=>({size:readNumber('#kitSize'+i),price:readNumber('#kitPrice'+i)}))
 for(let t=0;t<3;t++){
  const raw=$('#credit'+t).value
  data.credits[t]=raw===''?'':String(Number(raw))
  data.grants[t]=$('#grantMode'+t).value
  for(const [k] of features){
   const v=$('#fee'+k+t)
   data.rates[k].values[t]=v.disabled||v.value===''?'':String(Number(v.value))
   data.rates[k].unit=$('#unit'+k).value.slice(1)
  }
 }
}
function tabs(){
 return '<div class="editorNav" role="group" aria-label="编辑项目">'+[['price','套餐定价'],['credit','积分设置'],['access','功能权限']].map(([p,l])=>'<button type="button" data-part="'+p+'">'+l+'</button>').join('')+'</div>'
}
function focusEditor(target){
 const isPrice=/^[12]$/.test(target),isCredit=target.startsWith('grant')||target.startsWith('fee')
 pane(isCredit?'credit':!target||isPrice?'price':'access')
 let el=target?document.getElementById(isPrice?'price'+target+period:target.startsWith('grant')?'credit'+target.slice(-1):target.startsWith('fee')?target+0:'r'+target+0):null
 if(el?.disabled)el=el.closest('.editgrid').querySelector('input:enabled')||el.closest('.editgrid').querySelector('select')
 if(el){el.focus({preventScroll:true});if(!target.startsWith('grant'))el.scrollIntoView({block:'center',behavior:'instant'});if(el.select)el.select()}
}

function edit(target=''){
 const grid=(p,n,values,max)=>'<div class="editgrid"><span>'+n+'</span>'+values.map((v,i)=>field(p+i,tiers[i]+n,v,max,'required')).join('')+'</div>'
 let prices=periods.map((p,i)=>'<div class="editgrid dual"><span>'+p+'<span class="meta">元 / '+(i%2?'年':'月')+'</span></span>'+[1,2].map(t=>field('price'+t+i,tiers[t]+p+'价格',config.prices[t][i],9,'type="number" step="0.01" min="0.01" max="999999.99" inputmode="decimal" placeholder="待定"')).join('')+'</div>').join('')
 let items=features.map(([k,n],i)=>{
  let g=groups.find(a=>a[2]===i)
  return (g?'<h3>'+g[1]+'</h3>':'')+grid('r'+k,n,config.rights[k],24)
 }).join('')
 pop('editor',head('edit','编辑方案')+'<form id="form" novalidate>'+tabs()+'<section data-pane="price">'+
 '<h3>套餐价格</h3><p class="detail">包年填写全年总价，月均价格自动计算。价格留空时显示待定。</p><div class="editgrid dual"><b>计费周期</b><b>PRO</b><b>MAX</b></div>'+prices+
 '<h3>套餐名称与简介</h3>'+summary('套餐')+grid('name','显示名称',config.names,8)+grid('desc','一句介绍',config.desc,18)+
 '</section><section data-pane="credit">'+creditsEditor()+'</section><section data-pane="access"><h3>逐项权益</h3><p class="detail">每个格子都可以直接改。请写明单位和周期，如「每月 100 轮」。未定的项目可以保留「待定」或「建议可用」。</p>'+summary('具体权益')+items+'</section>'+
 '<div class="formfoot"><button class="linkbtn" type="button" data-default>恢复初始值</button><button type="button" class="linkbtn" data-export>导出网页</button><button class="cta" type="submit">保存并预览</button></div></form>')
 syncFees()
 $('#form').addEventListener('input',e=>{if(/^credit|^r/.test(e.target.id))syncFees()})
 focusEditor(target)
 $('#form').onsubmit=e=>{e.preventDefault();save(false)}
}
function readForm(){
 const form=$('#form')
 for(const el of form.querySelectorAll('input,textarea')){
    el.setCustomValidity(el.required&&!el.value.trim()?'请填写权益，暂时没定可写待定。':'')
    el.oninput=()=>el.setCustomValidity('')
 }
 config.packs.forEach((_,i)=>{
   const size=$('#kitSize'+i),price=$('#kitPrice'+i)
   if(size.value!==''&&Number(size.value)<=0)size.setCustomValidity('积分数应大于 0，暂未确定可留空。')
   if(price.value!==''&&!size.value)size.setCustomValidity('已填价格，请填写这一档包含多少积分。')
   if(price.value!==''&&Number(price.value)<=0)price.setCustomValidity('价格应大于 0，暂未确定可留空。')
 })
 const invalid=form.querySelector(':invalid')
 if(invalid){pane(invalid.closest('[data-pane]').dataset.pane);invalid.focus();invalid.reportValidity();return}
 const out=structuredClone(config)
 creditReadout(out)
 for(let t=0;t<3;t++){
   out.names[t]=$('#name'+t).value.trim()
   out.desc[t]=$('#desc'+t).value.trim()
   if(t)for(let i=0;i<4;i++){
     let x=$('#price'+t+i).value
     out.prices[t][i]=x===''?'':String(Number(x))
   }
   for(const [k] of features)out.rights[k][t]=$('#r'+k+t).value.trim()
 }
 return out
}
async function exportPage(data){
 // Keep offline resources in an inert document, outside the live page's content policy.
 const doc=document.implementation.createHTMLDocument('').importNode(document.documentElement,true)
 for(const sel of ['.wave','#period','#cards','#extra','#refill','#table','#editor','#order','#detail','#msg','#message']){
  const el=doc.querySelector(sel);el.replaceChildren();el.removeAttribute('open')
 }
 doc.setAttribute('data-standalone','yes')
 doc.querySelector('#initial').textContent=JSON.stringify(data).replace(/</g,'\\u003c')
 doc.querySelector('#status').textContent='方案预览'
 if(!document.documentElement.hasAttribute('data-standalone')){
  const {embedAssets} = await import('./offline.js')
  await embedAssets(doc)
 }
 const blob=new Blob(['<!doctype html>\n',doc.outerHTML],{type:'text/html;charset=utf-8'})
 const a=document.createElement('a')
 a.href=URL.createObjectURL(blob);a.download='花火会员方案_'+new Date().toISOString().slice(0,10)+'.html';a.click()
 setTimeout(()=>URL.revokeObjectURL(a.href),3000)
}
async function save(download){
 const data=readForm();if(!data)return
 config=data
 let ok=true
 try{localStorage.setItem(key,JSON.stringify(config))}catch{ok=false}
 if(download){
  try{await exportPage(data)}
  catch{tip('导出未完成，请检查网络后重试');return}
 }
 $('#editor').close();render()
 tip(download?'已生成包含本次修改的独立网页':ok?'已保存到当前浏览器':'当前浏览器无法持久保存，请导出网页保留方案')
}
function goCompare(){
 $('#compare').scrollIntoView({block:'start'})
}
document.addEventListener('click',e=>{
 const b=e.target.closest('button')
 if(!b)return
 const d=b.dataset,modal=b.closest('dialog')
 if('part' in d){pane(d.part);return}
 if('bundle' in d){
   selectedPack=Number(d.bundle)
   document.querySelectorAll('[data-bundle]').forEach(el=>el.setAttribute('aria-pressed',String(el.dataset.bundle===d.bundle)))
   if(modal&&$('#recharge'))refreshQuote()
   return
 }
 if('refill' in d){if(modal)modal.close();openRefill(d.refill);return}
 if('empty' in d){
   const t=Number(d.empty)
   if(![1,2].includes(t)||(current&&t!==current))return
   current=t;balance=0;render();openRefill();return
 }
 if('period' in d){
  period=Number(d.period)
  render()
  if(modal){order(chosen);$('#order [aria-pressed="true"]').focus({preventScroll:true})}
  else $('#period [aria-pressed="true"]').focus({preventScroll:true})
  $('#message').textContent=periods[period]+'，PRO '+money(amount(1))+'，MAX '+money(amount(2))+'，'+(auto()?'自动续费':'不自动续费')
 }else if('edit' in d){
  if(modal)modal.close()
  edit(d.edit)
 }else if('row' in d){showRow(d.row)}
 else if('plan' in d){if(modal)modal.close();order(Number(d.plan))}
 else if('close' in d){modal.close()}
 else if('pay' in d){
   current=chosen;balance=Number(config.credits[current]);modal.close();render()
   tip('已模拟开通 '+tiers[current]+' · '+periods[period]+'，未扣款')
 }else if('compare' in d){modal.close();goCompare()}
 else if('export' in d){save(true)}
 else if('default' in d){
   const where=$('[data-part][aria-pressed=true]').dataset.part
   const before=config;config=structuredClone(initial);edit('');pane(where);config=before
   $('#editor').scrollTop=0
 }else if(b.id==='resetDemo'){current=0;balance=null;render();tip('已退出模拟，回到 FREE')}
})
document.querySelectorAll('dialog').forEach(el=>el.addEventListener('click',e=>{
 if(el===e.target){let r=el.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)el.close()}
}))
$('#diff').onchange=comparison
function nav(){
 const on=$('#compare').getBoundingClientRect().top<130
 document.querySelectorAll('.links a').forEach((a,i)=>{if(i===Number(on))a.setAttribute('aria-current','location');else a.removeAttribute('aria-current')})
}
document.addEventListener('scroll',nav,{passive:true})
soundRibbon();render();nav()

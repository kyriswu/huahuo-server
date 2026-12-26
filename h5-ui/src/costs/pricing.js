// 所有可改的单价共用同一个目录。预算、供应商费率与实验原值分开存放。
import data from './data.json' with { type: 'json' }
import samples from './samples.json' with { type: 'json' }
import { applyReferences, checks, cloudInputs } from './checks.js'

export { data, samples }
export const scenes = Object.fromEntries(samples.scenes.map(s => [s.key, s]))
const { items, agents, asr } = data
const rows = []
const add = (group, id, label, unit, initial = null, currency = 'CNY', source = '') => {
  rows.push(Object.freeze({ group, id, label, unit, initial, currency, source }))
}
export const agentRates = {
  'personal-ip': ['ipOne', 'ipFull'], marketing: ['marketOne', 'marketFull'],
  'vlog-design': ['vlog'], 'language-style': ['styleUse'], 'content-sources': ['sources'],
  'creative-refinement': ['refine'], 'video-analysis': ['video'], 'deep-positioning': ['deepStart'],
}
export const agentScenes = {
  'personal-ip': 'ipone', marketing: 'marketingone', 'vlog-design': 'vlog', 'language-style': 'styleApply',
  'content-sources': 'source', 'creative-refinement': 'refine', 'video-analysis': 'videoOK', 'deep-positioning': 'deepOne',
}
const budgets = [
  ['A01', '普通 AI 对话', '轮', .02],
  ['B02', '语音转写', '音频小时', .60],
  ['C02', '智能纲要', '新生成一份', .04],
  ['E01', 'AI 润色', '次'],
  ['D02', '深度定位', '完整流程'],
  ['C05', '深度洞察', '份'],
  ['D04', '数字孪生 · 首次蒸馏', '份资产'],
  ['D05', '数字孪生 · 持续更新', '批'],
  ['D06', '数字孪生 · 创作时调用', '次'],
]
for (const args of budgets) add('常用预算', ...args)
for (const agent of agents) {
  agentRates[agent.key].forEach((id, i) => {
    const name = agent.budget ? agent.name + (i ? ' · 完整分步' : ' · 一次成稿')
      : agent.name + (id === 'deepStart' ? ' · 首次访谈' : '')
    add('创作任务', id, name, agent.budget ? '份' : '轮', agent.budget?.[i], 'CNY', '创作')
  })
}

// 未定价的功能允许补填每次或每月的独立预算，不把相同的供应商价格重复计入。
const units = {
  A02:'次', A04:'轮', A07:'次', B01:'媒体分钟', B03:'次', B04:'人', B06:'张',
  B07:'条', B08:'附件', C01:'次', C04:'次', C07:'次', C08:'次', C09:'次',
  D01:'份', D03:'次', E02:'篇', E03:'任务', E04:'批', E05:'段',
  F01:'批', F02:'账号日', F03:'次', F04:'轮', F06:'批', F07:'次', F08:'条',
  G02:'次', G03:'条', G04:'次', G05:'笔', H02:'GB', H04:'实例小时', H05:'月', H06:'次',
}
for (const item of items) {
  if (units[item.id]) add(checks[item.id]?.auto ? '场景参考' : '其他功能预算', item.id, item.name, units[item.id])
}

export const llmKeys = ['hit','miss','out','hitPeak','missPeak','outPeak','A05','A06']
const tokenUnit = '百万 Token'
for (const [id, name, rate] of [
  ['hit','空闲 · 命中输入',.02], ['miss','空闲 · 未命中输入',1], ['out','空闲 · 输出',4],
  ['hitPeak','高峰 · 命中输入',.04], ['missPeak','高峰 · 未命中输入',2], ['outPeak','高峰 · 输出',8],
]) add('模型与检索', id, 'DeepSeek '+name, tokenUnit, rate, 'CNY', '文本')
add('模型与检索','A05','联网搜索 Search','成功请求',.005,'CNY','联网')
add('模型与检索','A06','读网页 Fetch','成功请求',.005,'CNY','联网')
add('模型与检索','C06','百炼 · 向量化',tokenUnit,.125,'CNY','向量')
add('模型与检索','rerank','百炼 · 重排',tokenUnit,.50,'CNY','检索')
add('模型与检索','jev','Jev 1.16 标准',tokenUnit,.042,'USD','图谱')
add('模型与检索','jevPromo','Jev 1.16 优惠',tokenUnit,.021,'USD','图谱')
add('模型与检索','jevStarter','Jev Starter 套餐折算',tokenUnit,.66,'USD','图谱')
add('模型与检索','E06','AI 生图 · 历史参考','张',.22,'CNY','生图')
add('模型与检索','G01','验证码短信','计费条',.045,'CNY','短信')

add('语音与文件','A08','腾讯实时听写 2.0','音频小时',1,'CNY','听写')
add('语音与文件','txStandard','腾讯实时识别 · 标准档参考','音频小时',3.20,'CNY','听写')
add('语音与文件','txPack','腾讯录音文件识别 2.0','60 小时包',38.40,'CNY','听写')
add('语音与文件','docHour','Docling 解析算力','机时',1.200672,'CNY','文档')
add('语音与文件','docPage','混合 PDF · 满载折算','页',1.200672/60/36.69,'CNY','文档')
for (const [i,[name,,low,standard]] of asr.gear.entries()) {
  for (const [j,v] of [low,standard].entries()) {
    add('转写算力','gear'+i+'_'+j,name+' · '+(j?'常规':'低价'),'机时',v==='—'?null:Number(v),'CNY','转写')
  }
}
for (const [i,[name,low,standard]] of asr.scenarios.entries()) {
  add('转写场景','scene'+i+'_0',name+' · 低价','千分钟',low,'CNY','转写')
  add('转写场景','scene'+i+'_1',name+' · 常规','千分钟',standard,'CNY','转写')
}
add('链接与采集','fx','美元换算人民币','美元',7,'CNY','链接')
export const routes = [
  ['jd','抖音详情',.1], ['jdTransfer','抖音转链',.1],
  ['jx','小红书详情',.15], ['jxTransfer','小红书转链',.15], ['jxVideo','小红书视频补查',.15],
  ['jb','B 站详情',.1], ['jbTransfer','B 站转链',.1], ['jw','公众号文章',.1], ['jbSearch','B 站搜索',.1],
  ['td','抖音详情',.001], ['tdShare','抖音短链详情',.001], ['tx','小红书详情',.01],
  ['tb','B 站详情',.001], ['tbPlay','B 站播放地址',.001], ['tw','公众号文章',.01],
  ['tdSearch','抖音搜索',.01], ['txSearch','小红书搜索',.01], ['tbApp','B 站动态详情',.001],
]
for (const [id,name,price] of routes) {
  const usd = id.startsWith('t')
  add('链接与采集',id,(usd?'TikHub':'JustOneAPI')+' · '+name,'次',price,usd?'USD':'CNY','链接')
}
add('链接与采集','pod','小宇宙 · 单集直读','次',0,'CNY','链接')
for (const [id,label,unit,value,source] of [
  ['H01','OSS 标准同城冗余 · 参考','GB·月',.15,'存储'],
  ['ossNet','OSS 同城冗余 · 本期折后','GB·月',.12,'存储'],
  ['ossPack','OSS 历史 2 TB 包','月',276,'存储'],
  ['ossWrite','OSS 写请求','万次',.01,'流量'],['ossRead','OSS 读请求','万次',.01,'流量'],
  ['ossNight','OSS 外网流出 00–08 时','GB',.25,'流量'],['ossDay','OSS 外网流出 08–24 时','GB',.5,'流量'],
  ['cu','Zilliz 计算','CU·小时',1.25,'数据'],['dbStorage','Zilliz 存储','GB·月',.50,'数据'],
  ['H03','Milvus · 本期云市场账单','月',431.09,'数据'],
  ['manticore','Manticore','月',null,'数据'],['pg','PostgreSQL','月',null,'数据'],['redis','Redis','月',null,'数据'],
  ['other','其他用量','单位',null,'算力'],
]) add('云资源与其他',id,label,unit,value,'CNY',source)

for (const [id,label,unit,value] of cloudInputs) add('云资源与其他',id,label,unit,value,'CNY',id==='rdsAnnual'?'数据':'基建')

const basePrices = Object.fromEntries(rows.map(r => [r.id,r.initial]))
export const defaults = Object.freeze(applyReferences(basePrices, {}))
export const catalog = Object.freeze(rows.map(r=>Object.freeze({...r,initial:defaults[r.id]})))
export const rates = Object.freeze(Object.fromEntries(catalog.map(r => [r.id,r])))
export const primary = id => ({ A03:'ipOne', B05:'docPage', C03:'C02', F05:'B02' })[id] || id
const scenarioRate = /^scene([0-5])_([01])$/
export const clean = (id,v) => {
  if (!Object.hasOwn(rates,id)) return undefined
  if (v===null || v==='') return defaults[id]===null ? null : undefined
  if (typeof v!=='number' && !(typeof v==='string' && v.trim())) return undefined
  const n = Number(v)
  return Number.isFinite(n) && n>=0 && n<=1e12 ? n : undefined
}
export function safeEdits(saved) {
  const edits = {}
  if (saved && typeof saved==='object') {
    for (const [id,v] of Object.entries(saved)) {
      const n = clean(id,v)
      if (n!==undefined && n!==null) edits[id]=n
    }
  }
  return edits
}
export function resolve(edits = {}) {
  const p = {...defaults,...edits}
  // 基准按采集时的精度保留。改变主力机时费后，同一业务场景按价格比例联动。
  if (!Object.hasOwn(edits,'docPage')) p.docPage=p.docHour/60/36.69
  for (const {id, initial} of rows) {
    const m=scenarioRate.exec(id)
    if (m && !Object.hasOwn(edits,id)) {
      const key='gear2_'+m[2]
      p[id]=initial*(p[key]/defaults[key])
    }
  }
  return applyReferences(p, edits)
}
export function change(edits,id,v) {
  const next=clean(id,v)
  if (next===undefined) return false
  delete edits[id]
  if (next!==resolve(edits)[id]) edits[id]=next
  return true
}
export function model(p,usage,peak=false) {
  const suffix=peak?'Peak':''
  const {hit=0,miss=0,output=0,search=0,fetch=0}=usage
  return (hit*p['hit'+suffix]+miss*p['miss'+suffix]+output*p['out'+suffix])/1e6
    + search*p.A05+fetch*p.A06
}
export function agentQuote(p,q,percent=0) {
  const hit=q.in*percent/100
  return [false,true].map(peak=>model(p,{hit,miss:q.in-hit,output:q.out,search:q.net||0},peak))
}
export const ragFee = (p,query=100,rerank=10000) => (query*p.C06+rerank*p.rerank)/1e6
export const recording = (p,minutes=60,count=1) => p.B02*minutes/60 + p.C02*count
export function routeCost(p,ids) {
  if (!ids.length) return null
  return ids.reduce((a,k)=>a+p[k]*(rates[k].currency==='USD'?p.fx:1),0)
}
export function asrQuote(p,index,minutes,share=null) {
  const [label,,,unit]=asr.scenarios[index]
  const low=p['scene'+index+'_0'], standard=p['scene'+index+'_1']
  const lo=low*minutes/1000,hi=standard*minutes/1000
  return {label,low,standard,lo,hi,unit,mixed:share===null?null:(lo*share+hi*(100-share))/100}
}
export const reprice = (p,s) => s.known ? model(p,s,true)/s.known : null
export function gearFee(p,index,market) {
  const price=p['gear'+index+'_'+market]
  if (price===null) return []
  const speeds=asr.gear[index][1].replaceAll(',','').split('–').map(Number)
  return speeds.reverse().map(n=>price*1000/n)
}

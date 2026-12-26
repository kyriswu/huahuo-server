// 核对的是一次具体操作。只有计价单位一致的场景才给原空白项提供联动参考。
export const batches = [
  ['流程与用量', ['B01','B03','B04','B07','C07','C09','F04','F07']],
  ['云账单与分摊', ['H02','H04','H05','manticore','pg','redis']],
  ['是否单独收费', ['A07','C04','F01','F03','F06','F08']],
]

// 12 月 24 日三台服务器的日摊销含订阅盘。备份是独立的用量费。
export const cloudInputs = [
  ['ecsSmall','2 核服务器 · 含订阅盘','天',5.8327112069],
  ['ecsLargeA','4 核服务器 A · 含系统盘','天',6.1439042357],
  ['ecsDisk200','4 核服务器 A · 200 GiB 数据盘','天',5.8138015522],
  ['ecsLargeB','4 核服务器 B · 含订阅盘','天',8.0653390913],
  ['rdsAnnual','PostgreSQL 测试实例 · 含 20 GB','年',129.6],
  ['backupHour','数据库备份 · 计费容量','GB·小时',.001],
]

const cpu = seconds => p => seconds * p.gear0_1 / 3600
const vector = tokens => p => tokens * p.C06 / 1e6
const search = (question, candidates) => p => (question * p.C06 + candidates * p.rerank) / 1e6
const jev = (tokens, key) => p => tokens * p[key] * p.fx / 1e6
const largeA = p => p.ecsLargeA + p.ecsDisk200
const hostDay = p => p.ecsSmall + largeA(p) + p.ecsLargeB
const night = 3.400637, day = 28.291057
const noCall = () => 0
const cpuNote = '以本机耗时占用一台按需 CPU 折算。未测云端等待、传输、存储和空闲。已分摊主机成本时不再加这笔。'
const tokenNote = '调用次数来自本地流程。外部服务用测试回包，Token 由离线分词器估计，最终以供应商回执为准。'

export const checks = {
  B01: {
    kind:'本机耗时', auto:true, label:'720p 抽音轨 · 每分钟',
    finding:'1 分钟 720p 视频，抽音轨耗时中位数 0.039816 秒。',
    method:'用项目的音频处理代码跑了 7 组素材，共 45 次。抽帧另测，未计入默认抽音轨步骤。',
    limit:cpuNote, keys:['gear0_1'], refs:['asr','bench'],
    scenarios:[
      ['720p 视频 1 分钟 · 0.039816 秒',cpu(.039816)],
      ['1080p 视频 1 分钟 · 0.039489 秒',cpu(.039489)],
      ['M4A 音频 1 小时 · 0.708555 秒',cpu(.708555)],
      ['另测 720p 每 5 秒抽 1 帧 · 1 分钟视频',cpu(.046557917)],
      ['另测 1080p 每 5 秒抽 1 帧 · 1 分钟视频',cpu(.082132334)],
    ],
  },
  B03: {
    kind:'本机耗时', auto:true, label:'12 秒录音 · 首次录入',
    finding:'服务已启动时，12 秒录音首次录入用时 0.198 秒，重录约 0.197 秒。',
    method:'声纹模型用合成音频完成 40 次有效录入，按每组 10 次的中位数折算。另测 9 秒输入被拒绝。模型加载只测了一次，供单独分摊。',
    limit:cpuNote, keys:['gear0_1'], refs:['voice'],
    scenarios:[
      ['首次录入 12 秒 · 0.198040 秒',cpu(.19804)],
      ['重新录入 12 秒 · 0.196821 秒',cpu(.196821)],
      ['录入 10 秒 · 0.169067 秒',cpu(.169067)],
      ['录入 15 秒 · 0.243038 秒',cpu(.243038)],
      ['独立加载模型一次 · 1.768868 秒',cpu(1.768868)],
    ],
  },
  B04: {
    kind:'本机耗时', auto:true, label:'每人 6 秒 · 2 个候选',
    finding:'每位有效说话人比对一次。一次可以比对多个候选声纹。',
    method:'共 60 次有效比对。另测切片逻辑，2 秒片段被跳过，1、2、5 人各说 6 秒生成 1、2、5 个片段。只测推理耗时，未把音频切片、实名写回或整段转写加入。',
    limit:cpuNote, keys:['gear0_1'], refs:['voice'],
    scenarios:[
      ['每人 6 秒，2 个候选 · 0.108461 秒',cpu(.108461)],
      ['每人 6 秒，1 个候选 · 0.109751 秒',cpu(.109751)],
      ['每人 6 秒，5 个候选 · 0.108891 秒',cpu(.108891)],
      ['每人 12 秒，5 个候选 · 0.199254 秒',cpu(.199254)],
      ['没有合格片段 · 仅比对费',noCall],
    ],
  },
  B07: {
    kind:'接口试算', auto:true, label:'抖音长链 · JustOneAPI',
    finding:'同一条链接可能要先转链，再取详情，有时还得补查播放地址。',
    method:'本地重放 20 条路径，19 条得到解析结果。TikHub 的 B 站短链本地展开失败时没有发外部请求。下表按成功调用计价。',
    limit:'仅含解析。转写、纲要、存储和后续索引另算。失败计费与账户折扣以实际账单为准。完整路径见金额试算中的链接导入。',
    keys:['jd','jdTransfer','jx','jxTransfer','jxVideo','jb','jbTransfer','jw','td','tx','tb','tbPlay','tw','fx'], refs:['joaccount','tkprice','tksuccess'], calc:7,
    scenarios:[
      ['JustOneAPI · 抖音长链，取一次详情',p=>p.jd],
      ['JustOneAPI · 抖音，转链再取详情',p=>p.jdTransfer+p.jd],
      ['JustOneAPI · 小红书图文长链',p=>p.jx],
      ['JustOneAPI · 小红书转链、详情、补查',p=>p.jxTransfer+p.jx+p.jxVideo],
      ['JustOneAPI · B 站直接取详情',p=>p.jb],
      ['JustOneAPI · B 站转链再取详情',p=>p.jbTransfer+p.jb],
      ['JustOneAPI · 公众号文章',p=>p.jw],
      ['TikHub · 抖音长链',p=>p.td*p.fx],
      ['TikHub · 小红书图文',p=>p.tx*p.fx],
      ['TikHub · B 站取详情和 1 段地址',p=>(p.tb+p.tbPlay)*p.fx],
      ['TikHub · B 站取详情和 2 段地址',p=>(p.tb+2*p.tbPlay)*p.fx],
      ['TikHub · 公众号文章',p=>p.tw*p.fx],
    ],
  },
  C07: {
    kind:'请求试算', auto:true, label:'混合搜索 · 2 个候选',
    finding:'查询向量计一次，开启重排且有候选时再计重排。只查文件关键词时没有这两笔模型费。',
    method:'在独立数据库写入千字正文，命中 2 段。另测 0、1、5、10、20 条候选。重排按每段带一次问题估计，数据库另按月分摊。',
    limit:tokenNote, keys:['C06','rerank'], refs:['qe','qr','filefilter'], calc:9,
    scenarios:[
      ['混合搜索 · 查询 4 + 重排 720 Token',search(4,720)],
      ['文件关键词 · 仅新增模型费',noCall],
      ['无候选 · 查询 7 Token',vector(7)],
      ['1 条候选 · 查询 7 + 重排 522',search(7,522)],
      ['5 条候选 · 查询 7 + 重排 2,688',search(7,2688)],
      ['10 条候选 · 查询 7 + 重排 5,436',search(7,5436)],
      ['20 条候选 · 查询 7 + 重排 10,934',search(7,10934)],
    ],
  },
  C09: {
    kind:'任务试算', auto:true, label:'千字正文加 6 字 · 索引开启',
    finding:'千字正文末尾加 6 个字，只有改动的 1 段重新向量化。',
    method:'在独立 PostgreSQL 运行资产保存和索引任务。首次切成 2 段。改名和手改纲要只刷新索引信息，同一请求重试、原文重存均未新增向量调用。',
    limit:tokenNote+' 只算正文向量，不含首次纲要和数据库月费。', keys:['C06'], refs:['qe','chunk','asset'], calc:9,
    scenarios:[
      ['仅改动的一段 · 183 Token',vector(183)],
      ['首次千字入库 · 708 Token',vector(708)],
      ['改名、相同正文或同请求重试 · 新增向量费',noCall],
      ['关闭正文索引 · 新增向量费',noCall],
    ],
  },
  F04: {
    kind:'接口试算', auto:true, label:'B 站 · 1 次搜索和 1 次详情',
    finding:'采集按已发出的计费请求算。内容即使被筛掉，查询也可能已经付费。',
    method:'本地跑过两家服务的 5 条采集路径。B 站样例返回 2 条候选，筛到 1 条再取详情。下表只计成功的搜索和详情调用。',
    limit:'共享内容只采一次。未计后续转写、标签和索引。实际账单需要同一批次的成功请求数，不能按入库条数反推。',
    keys:['jbSearch','jb','jx','tdSearch','td','txSearch','tbApp','fx'], refs:['world','joaccount','tkprice'],
    scenarios:[
      ['JustOneAPI · B 站搜索和 1 次详情',p=>p.jbSearch+p.jb],
      ['JustOneAPI · 小红书直接取详情',p=>p.jx],
      ['TikHub · 抖音搜索和 1 次详情',p=>(p.tdSearch+p.td)*p.fx],
      ['TikHub · 小红书仅搜 1 页',p=>p.txSearch*p.fx],
      ['TikHub · B 站直接取详情',p=>p.tbApp*p.fx],
    ],
  },
  F07: {
    kind:'请求试算', auto:true, label:'16 条重排 · JevModel',
    finding:'16 条候选走 JevModel 分 2 批，补搜 2 轮且每轮满 16 条，共 6 批。',
    method:'跑了关键词、重排和补搜。默认按 JevModel Starter 用满且倍率 1 倍折算。TypeSafe 是另一条路径，优惠价仅按 2026 年 12 月 31 日 UTC 前的条件展示。',
    limit:tokenNote+' 服务商、倍率和补搜开关按实际部署确认。', keys:['jevStarter','jev','jevPromo','fx'], refs:['jev','world'],
    scenarios:[
      ['JevModel · 16 条，2 批，2,122 Token',jev(2122,'jevStarter')],
      ['JevModel · 满候选补搜 2 轮，6 批，7,640 Token',jev(7640,'jevStarter')],
      ['TypeSafe · 16 条，1 批，2,091 Token，标准价',jev(2091,'jev')],
      ['TypeSafe · 同场景，优惠价',jev(2091,'jevPromo')],
      ['TypeSafe · 少量候选补搜 1 轮，528 Token，标准价',jev(528,'jev')],
      ['TypeSafe · 少量候选补搜 2 轮，1,069 Token，标准价',jev(1069,'jev')],
      ['关键词直接返回 · 仅重排模型费',noCall],
    ],
  },
  H02: {
    kind:'账单折算', auto:true, label:'本月出网加权 · 每 GB',
    finding:'账单上的外网流出按时段收费。用两档实际流量占比算每 GB 均价。',
    method:'12 月 26 日查看 12 月未结账单。按各档应付金额和费率反推，闲时 3.400637 GB，忙时 28.291057 GB，合计应付 14.99568775 元。',
    limit:'这是账号样本。上传和内网读取不计入这笔外网流出，反复播放按实际出网量计算。请求、存储、加速和转码另核。',
    keys:['ossDay','ossNight'], refs:['oss','aliBill'], calc:8,
    scenarios:[
      ['按账单流量加权 · 每 GB',p=>(night*p.ossNight+day*p.ossDay)/(night+day)],
      ['00–08 时 · 1 GB',p=>p.ossNight],
      ['08–24 时 · 1 GB',p=>p.ossDay],
      ['本期两档流量合计 · 31.691694 GB',p=>night*p.ossNight+day*p.ossDay],
    ],
  },
  H04: {
    kind:'账单折算', auto:true, label:'三台均价 · 每实例小时',
    finding:'三台包年服务器含订阅盘，按一天 72 个实例小时分摊。',
    method:'12 月 24 日按生效订阅的日摊销求和，除以 3 台 × 24 小时。固定月均按 365 天除以 12 个月折算。12 月 26 日已核对测试集群的三台主机和订阅盘。',
    limit:'包含共同使用和闲置的时间。独立按量盘和弹性任务另核。Redis、搜索、监控等已占用这批机器，分拆后不能再加一次整机费。',
    keys:['ecsSmall','ecsLargeA','ecsDisk200','ecsLargeB'], refs:['aliBill','ops'],
    scenarios:[
      ['三台平均 · 每实例小时',p=>hostDay(p)/72],
      ['2 核 · 每实例小时',p=>p.ecsSmall/24],
      ['4 核 A · 含数据盘，每实例小时',p=>largeA(p)/24],
      ['4 核 B · 每实例小时',p=>p.ecsLargeB/24],
      ['三台合计 · 月均',p=>hostDay(p)*365/12],
    ],
  },
  H05: {
    kind:'部分账单', label:'仅核实备份单价', status:'月费待分摊',
    finding:'数据库备份按计费容量和时间收费。日志与监控还占用共用服务器。',
    method:'12 月 26 日回读本月备份，应付 0.847599569 元，折合 847.599569 GB·小时。测试环境的日志和监控指标保留 30 天。五个本地卷共申请 12 GiB，复用 200 GiB 数据盘。',
    limit:'本月尚未结算。按申请容量分出 6% 的盘费仅作示例，已含在 H04。日志和监控的真实用量、独立安全服务与额外副本未核实，完整月费留空。',
    keys:['backupHour','ecsDisk200'], refs:['aliBill','ops'],
    scenarios:[
      ['仅数据库备份 · 每 GB 每小时',p=>p.backupHour],
      ['本月已出账备份用量 · 按当前单价',p=>847.599569*p.backupHour],
      ['假设备份计费 1 GB，存 30 天',p=>720*p.backupHour],
      ['监控盘分摊 · 12 ÷ 200 × 数据盘月均费用',p=>12/200*p.ecsDisk200*365/12],
    ],
  },
  manticore: {
    kind:'共用主机', label:'已含在 H04', status:'月费待分摊',
    finding:'文件关键词搜索使用共用的 4 核服务器，运行 1 个副本。',
    method:'核对节点和订阅盘，服务在 4 核 A。测试部署申请 0.1 核和 384 MiB 内存，声明 5 GiB 本地卷。若按申请核数分摊，0.1 ÷ 4 得到 2.5%。',
    limit:'缺整月实际占比。只按 CPU 申请量举例，未另分内存和磁盘。以下金额从 H04 分出。',
    keys:['ecsLargeA','ecsDisk200'], refs:['aliBill','filefilter'], calc:10,
    scenarios:[
      ['按申请 CPU 占 4 核 A 的 2.5% · 月均示例',p=>largeA(p)*365/12*.025],
      ['4 核 A 整机月均 · 分摊基数',p=>largeA(p)*365/12],
    ],
  },
  pg: {
    kind:'订阅折算', auto:true, label:'测试实例 · 每月',
    finding:'测试数据库的年费已含 20 GB 存储，按 12 个月平摊。',
    method:'核对云数据库生效中的计算和存储订阅，合计 129.60 元一年。按实际归属再分给使用该实例的功能。',
    limit:'这里只算测试实例。超出免费额度的备份见 H05，不能套作正式环境的报价。',
    keys:['rdsAnnual'], refs:['aliBill'], calc:10,
    scenarios:[
      ['年费 ÷ 12 · 每月',p=>p.rdsAnnual/12],
      ['整年订阅 · 含存储',p=>p.rdsAnnual],
    ],
  },
  redis: {
    kind:'共用主机', label:'已含在 H04', status:'月费待分摊',
    finding:'集群内有 1 个就绪的 Redis 副本，所在的 2 核服务器已经计算在 H04。',
    method:'12 月 26 日核对部署、节点与当月产品账单，未见单列的云 Redis 费用。容器成本洞察未启用，缺每月资源占比。',
    limit:'下方 1% 用来说明怎么分摊。尚未测到真实占比，月费留空。分摊时应从主机费用里划出这笔。',
    keys:['ecsSmall'], refs:['aliBill','ops'], calc:10,
    scenarios:[
      ['2 核主机整机月均 · 分摊基数',p=>p.ecsSmall*365/12],
      ['每占主机 1% · 月均示例',p=>p.ecsSmall*365/12*.01],
    ],
  },
  A07: {
    kind:'代码与测试', label:'另计长期记忆待确认', status:'独立费用待核',
    finding:'同一会话追问用已有对话记录。跨会话整理长期记忆还没有独立用量。',
    method:'核对会话存储和记忆配置，跑过 5 组、21 个相关测试。发现语言风格和定位会话的专门逻辑，未确认通用的长期记忆后台整理任务。',
    limit:'摘要已包含在原对话成本内。不能把摘要均价当作每次长期记忆的费用。', keys:['A01'], refs:['mem','history'],
    scenarios:[['原对话预算 · 每轮已含摘要，仅对照',p=>p.A01]],
  },
  C04: {
    kind:'任务核对', label:'个人资产 · 未见独立调用', status:'未见单独计费',
    finding:'保存、改正文、改名和手动改标签，均未新增个人资产 AI 打标任务。',
    method:'读取隔离数据库的任务变化。行业动态有另一条分类流程，1、8、9、20 条候选各触发 1、1、2、3 批测试请求。',
    limit:'仅覆盖已测个人资产路径。行业动态的分类费不加到个人资产上，也不重复计算纲要内的标签。', keys:[], refs:['asset','world'],
    scenarios:[['已测个人资产操作 · 仅新增打标模型费',noCall]],
  },
  F01: {
    kind:'客户端代码', label:'当前榜单 · 随应用展示', status:'未见单独计费',
    finding:'当前推荐页用内置热点样例。仅打开页面，未见单独查榜或逐条核验原文。',
    method:'沿 App 首页推荐数据追到本地样例来源。未确认线上批量热点抓取和核验任务。',
    limit:'如果以后接入真实查榜，应按成功的搜索和读页次数计。公共采集按批次核算，不能按浏览人数重复加。', keys:['A05','A06'], refs:['net'],
    scenarios:[
      ['当前内置内容展示 · 外部查榜调用费',noCall],
      ['假设另做 1 次搜索和 1 次读页 · 仅示例',p=>p.A05+p.A06],
    ],
  },
  F03: {
    kind:'客户端代码', label:'发送后归入对话', status:'计入原对话',
    finding:'点击深入选题会带入对话草稿。真正发送后，按对话或实际创作任务计一次。',
    method:'从推荐详情的点击事件跟到聊天入口，未见点击时单独触发延展模型。',
    limit:'下方对话只是普通问答的暂定预算。调用智能体时，按实际任务记录，不再叠加本项。',
    keys:['A01'], refs:['chat'], calc:0,
    scenarios:[['只打开草稿 · 新增模型费',noCall],['发送为 1 轮普通对话 · 归 A01',p=>p.A01]],
  },
  F06: {
    kind:'流程核对', label:'刷新列表 · 读取已有内容', status:'共用查询资源',
    finding:'刷新行业动态会查数据和索引，未见每刷新一次就调用生成模型。',
    method:'用无关注、空列表及 20、50 条样本跑列表服务。20 条时有 3 次业务查询、2 次权限检查、1 批索引读取，50 条读 2 批索引。',
    limit:'查询占用数据库和服务器。首次生成领域、独立个性化任务和后台刷新未取得单独计费记录。',
    keys:[], refs:['world','asset'], calc:10,
    scenarios:[['已测刷新 · 仅新增生成模型费',noCall]],
  },
  F08: {
    kind:'任务试算', auto:true, label:'手动沉淀千字 · 索引开启',
    finding:'App 保存已有正文和来源。测试中没有重新解析原链接，也没有新建纲要和打标任务。',
    method:'按 App 保存方式在隔离数据库提交千字文章和来源，开启索引时新增 1 份资产、1 个索引任务、3 段向量。同一请求重试没有新增任务。换新请求再次提交可能另存一份。',
    limit:tokenNote+' 只核算手动保存。自动学习任务没有独立用量，不能套用本价。', keys:['C06'], refs:['asset','world','qe'], calc:9,
    scenarios:[
      ['开启索引 · 正文和来源共 741 Token',vector(741)],
      ['同一请求重试 · 新增向量费',noCall],
      ['关闭索引 · 新增向量费',noCall],
    ],
  },
}

export const referenceIds = Object.keys(checks).filter(id=>checks[id].auto)
export function applyReferences(prices, edits) {
  for (const id of referenceIds) {
    if (!Object.hasOwn(edits,id)) prices[id]=Number(checks[id].scenarios[0][1](prices).toFixed(12))
  }
  return prices
}

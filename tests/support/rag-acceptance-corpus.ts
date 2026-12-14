export const qualityCorpus=[
  {id:'cn',title:'港区归档记录',body:'青桐港的归档样本每周四必须完成质检。'},
  {id:'abbr',title:'Recovery sheet',body:'The billing RTO is exactly 17 minutes. The RPO is four minutes.'},
  {id:'name',title:'偏远站点交接',body:'赫缇亚常驻苍枫站，交接令为青盐。'},
  {id:'short',title:'海事维护手册',body:'潮汐观测仪每六周校准一次。'},
  {id:'mixed',title:'检索索引配置',body:'向量 HNSW 线上 M 参数为二十四。'},
  {id:'title',title:'秘钥题名雪貂',body:'该栏目记录普通庭院护理与草坪灌溉。'},
  {id:'repeat',title:'长文重复案例',body:Array.from({length:22},(_,i)=>`# 第 ${i+1} 份背景\n\n${'旧表格只讨论灯光与椅子。'.repeat(17)}`).join('\n\n')
    +'\n\n# 结论\n\n藻蓝计划的新表格只在星期三提交。'},
  {id:'ocr',title:'扫描票据',body:'星桥发票 OCR 识别的校验号是 K81Z。'},
  {id:'noise',title:'相似但无关',body:'索引版本和网络 RTO 配置均保持默认值。请按旧表更新灯光。'},
] as const;

export const qualityQuestions=[
  {group:'chinese',subset:'development',query:'青桐港 质检',id:'cn',span:'每周四必须完成质检'},
  {group:'acronym',subset:'development',query:'billing RTO',id:'abbr',span:'17 minutes'},
  {group:'name',subset:'holdout',query:'赫缇亚',id:'name',span:'常驻苍枫站'},
  {group:'short',subset:'holdout',query:'潮汐',id:'short',span:'每六周校准一次'},
  {group:'mixed',subset:'development',query:'向量 HNSW 参数',id:'mixed',span:'二十四'},
  {group:'title',subset:'holdout',query:'秘钥题名雪貂',id:'title',span:'秘钥题名雪貂'},
  {group:'repetition',subset:'development',query:'藻蓝计划 新表格',id:'repeat',span:'星期三提交'},
  {group:'ocr',subset:'holdout',query:'星桥发票 K81Z',id:'ocr',span:'K81Z'},
  {group:'no_answer',subset:'holdout',query:'zebraunseenprompt',id:null,span:null},
  {group:'no_answer',subset:'holdout',query:'种植火星棉花的税率',id:null,span:null},
] as const;

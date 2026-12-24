import type { Candidate, Recall } from './contracts.js';

// Aliases can only match a leaf already present in the supplied snapshot.
export type Aliases = Readonly<Record<string, readonly string[]>>;
export const aliases: Aliases = {
  人工智能: ['AI技术'], AI智能体: ['智能体','AI Agent'], 生成式人工智能: ['生成式AI','AIGC'],
  手机: ['iPhone','苹果手机','安卓手机','智能机'], 无人机: ['航拍机','穿越机'],
  手机配件: ['手机壳','手机膜'], 智能穿戴: ['智能手表','智能手环','运动手表','智能眼镜'],
  半导体与芯片: ['芯片','半导体'], 充电设备: ['充电桩','充电器','快充'], 电池: ['锂电池'],
  会展与活动策划: ['会展','展台搭建'], 实体门店经营: ['开店','门店经营'],
  球类培训: ['网球课','羽毛球课'], 摄影培训: ['摄影课'], 滑雪培训: ['滑雪课','滑雪教练'],
  无人机培训: ['无人机执照','无人机考试','无人机考证'],
  摄影: ['照相','拍照','相机','拍摄','构图','照片'], 摄像与视频制作: ['拍视频','摄像','视频拍摄'],
  人像写真: ['人像','写真'], 旅拍: ['旅行跟拍'], 商业与产品摄影: ['商业摄影','产品摄影'],
  图片后期与修图: ['调色','修图','后期处理'], 运动与户外服饰: ['骑行服','滑雪服','冲锋衣','运动服'],
  鞋类: ['球鞋','跑鞋','雪鞋'], 钟表与腕表: ['腕表'], 睡眠健康: ['睡眠'], 运动康复: ['运动损伤'],
  网球: ['tennis'], 羽毛球: ['羽球'], 骑行: ['公路车','山地车','骑车','自行车'],
  家装: ['装修'], 智能家居: ['全屋智能','米家智能','智能家电'], 家用电器: ['家电'],
  灯具照明: ['灯具','灯光照明'], 热水器: ['燃气热水器'], 汽车: ['轿车','SUV'],
  二手车: ['二手汽车'], 新能源汽车: ['电动汽车','新能源车','纯电','插混','增程车','混动车'],
  房车与露营车: ['房车','露营车'], 汽车维修: ['修车'], 车用电池: ['动力电池','车载电池'],
  烘焙: ['烘烤','烤箱','烤面包','烤蛋糕'], 甜品与糖水: ['甜品','甜点','糖水'],
  面包: ['吐司','可颂','欧包'], 咖啡: ['拿铁','美式咖啡','手冲','意式浓缩','咖啡豆','卡布奇诺'],
  户外用品: ['帐篷','睡袋','天幕','滑雪板','登山杖'], 露营: ['野营','营地','扎营'],
  滑雪: ['雪场','双板','单板滑雪'], 徒步登山: ['徒步','登山'],
  电子产品回收: ['手机回收','回收手机','回收旧手机','回收废旧手机'],
  烧烤与烤肉: ['烧烤','烤肉'], 研学与营地教育: ['研学'], 商业空间装修: ['店装修','门店装修'],
};

export const normalize = (s: string) => s.normalize('NFKC').toLowerCase();

export function createRecall(words: Aliases = aliases, limit = 8): Recall {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('TAGGING_INVALID_LIMIT');
  return (article, catalog) => {
    const title = normalize(article.title);
    const topics = normalize(article.topics.join(' '));
    const body = normalize(article.text);
    const sources = new Set(article.sourceTagIds);
    const hits: (Candidate & {weight: number})[] = [];
    for (const tag of catalog) {
      const name = tag.path[2];
      const extra = Object.hasOwn(words, name) ? words[name]! : [];
      let inTitle = false, inTopics = false, count = 0, offset: number | undefined;
      for (const term of new Set([name, ...extra].map(normalize))) {
        if (!term) continue;
        inTitle ||= title.includes(term);
        inTopics ||= topics.includes(term);
        let n = 0;
        for (let at = body.indexOf(term); at !== -1 && n < 4; at = body.indexOf(term, at + term.length)) {
          offset ??= at;
          n++;
        }
        count = Math.max(count, n);
      }
      const weight = Number(inTitle) * 4 + count * 2 + Number(inTopics) * 2;
      // Old articles can carry a leaf ID. A broader source only prioritizes matched children.
      const direct = sources.has(tag.id);
      if (!weight && !direct) continue;
      const fromSource = direct || (tag.parentId !== undefined && sources.has(tag.parentId));
      hits.push({...tag, weight, fromSource, offset});
    }
    // Retain source hints without allowing many weak hits to displace all text matches.
    hits.sort((a,b) => b.weight - a.weight || a.id.localeCompare(b.id));
    const seeds = hits.filter(t => t.fromSource).slice(0, Math.ceil(limit / 2));
    return [...seeds, ...hits.filter(h => !seeds.includes(h))].slice(0, limit);
  };
}

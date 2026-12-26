import { buildChunks, indexSpec, inputHash, splitMaterial } from '../src/modules/external-world/material.js';
import type { WorldArticle } from '../src/integrations/search-index/world.js';
import type { Platform } from '../src/modules/collection-config/plan.js';
import type { WorldMaterial } from '../src/modules/external-world/provider.js';

export const caller = {workload:'test-reader', platforms:['bilibili','douyin','xiaohongshu']} as const;
export async function work(id: number, title: string, text: string, platform: Platform = 'douyin',
  publishedMs = 1200, topics: string[] = [], part: WorldMaterial['parts'][number]['part'] = 'body') {
  const material: WorldMaterial = {
    title, topics, accessMode:'public', publishedMs, mediaKind:'article', description:'', author:'', coverUrl:'',
    parts:[{part, text, origin:part === 'transcript' ? 'asr' : 'platform'}],
  };
  const sources = splitMaterial(id, material, id * 100);
  const parts = sources.map(s => s.info);
  const fields = {title_raw:title, description_raw:'', topics_json:JSON.stringify(topics)};
  const head: WorldArticle = {
    id:2*id, article_id:id, record_kind:'head', ...fields, platform, platform_item_id:String(id),
    media_kind:material.mediaKind, author_name:'', cover_url:'', source_url:'https://example.org/' + id,
    collected_ms:2000, first_seen_ms:2000, last_seen_ms:2000, published_ms:publishedMs,
    material_state:'complete', parts_json:JSON.stringify(parts), input_hash:inputHash(fields, parts),
    active_build_id:1, index_spec:indexSpec, access_mode:'public', withdrawn_ms:0,
  };
  const chunks = await buildChunks(head, sources, 1, id*100);
  return {head, sources, blocks:sources.flatMap(s => s.blocks), chunks};
}

export function worldCorpus(base: number) {
  return Promise.all([
    work(base+1, '网球 发球机', 'x7 双目 视觉 预测 落点', 'douyin', 1200, ['运动']),
    work(base+2, '训练', '网球 网球 发球机', 'bilibili', 1300, ['球场']),
    work(base+3, '技术', 'x7 双目 视觉 原理', 'bilibili', 1400, ['科技']),
    work(base+4, '运动', '网球 运动员', 'douyin', 1500, ['训练']),
    work(base+5, '光学', '双目 视觉 成像', 'douyin', 1600, ['视觉']),
    work(base+6, '相机', '双目 镜头 视觉', 'douyin', 1700, ['光学']),
  ]);
}

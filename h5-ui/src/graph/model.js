// 资产 ID 用于识别两端，数组下标只在当前图内有效。每条线只存一次，两端都能找到对方。
export function buildGraph({ nodes, edges: links }) {
  const index = new Map(nodes.map((node, i) => [node.assetId, i]));
  const neighbors = nodes.map(() => []);
  const edges = [];
  const seen = new Set();
  for (const { sourceId, targetId, evidence } of links) {
    const a = index.get(sourceId);
    const b = index.get(targetId);
    if (a === undefined || b === undefined || a === b) continue;
    const key = `${Math.min(a, b)}:${Math.max(a, b)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ a, b, evidence: evidence?.trim() ?? '' });
    neighbors[a].push(b);
    neighbors[b].push(a);
  }
  return { nodes, edges, neighbors };
}

export function sliceGraph(graph, focus = null) {
  if (focus === null) return { ids: graph.nodes.map((_, i) => i), edges: graph.edges };
  // 邻居之间的连线不属于焦点的直接关联。
  return {
    ids: [focus, ...graph.neighbors[focus]],
    edges: graph.edges.filter(({ a, b }) => a === focus || b === focus),
  };
}

const examples = [
  ['秋季选题会', '我们决定先做一次人物采访，剪一条三分钟的短片。采访从对方第一次独立完成的作品讲起，后半段再介绍现在的工作。'],
  ['受访者提纲', '先请对方讲一次记忆最深的采访。接下来问当时发生了什么、谁在现场，以及最后做了什么决定。'],
  ['第一次拍采访', '开拍后，我发现自己总是急着问下一题。后来我在对方回答后多等了三秒，才听到最值得留下来的那句话。'],
  ['镜头里的细节', '同一段回答，我准备了一个面部近景和两个手部特写。剪辑时把停顿和动作留在画面里。'],
  ['采访问答', '问：什么时候意识到这个题值得拍？答：第一次听到故事的时候。我记下了当时的时间、地点和那句原话。'],
  ['外拍记录', '上午十点到达外景，光线正好。我们先录了三十秒环境音，再拍入口、工作台和采访对象走进画面的镜头。'],
];
const series = [
  '春日计划', '沿街走访', '周末观察', '午后对谈', '夏日现场',
  '雨天笔记', '秋季回访', '夜间记录', '冬日专题', '年末回顾',
];
const topics = [
  '采访', '拍摄', '内容选题', '分镜', '收音', '剪辑',
  '城市漫步', '老街', '夜市', '社区生活', '小店', '城市记忆',
  '手工艺', '木作', '陶艺', '纺织', '材料', '工作室',
  '产品设计', '用户研究', '原型', '可用性', '使用场景', '设计评审',
  '阅读', '写作', '编辑', '人物故事', '出版', '创作习惯',
];

function sampleAsset(i) {
  const offset = i - examples.length;
  const assetId = `00000000-1111-4111-8111-${String(offset < 0 ? i : 1000 + i).padStart(12, '0')}`;
  if (offset < 0) {
    const [title, excerpt] = examples[i];
    return { assetId, title, excerpt };
  }
  const group = series[Math.floor(offset / topics.length)];
  const topic = topics[offset % topics.length];
  return {
    assetId,
    title: `${group} · ${topic}`,
    excerpt: `这是一份用于图谱预览的示例笔记。本期「${group}」围绕「${topic}」整理现场的提问、观察和下一次回访的线索。`,
  };
}

// 与 Flutter 示例相同，只在内存中生成。主题词用于拼标题，不参与连线。
export function makeDemo() {
  const nodes = Array.from({ length: 300 }, (_, i) => sampleAsset(i));
  const edges = [];
  function link(a, b) {
    edges.push({ sourceId: nodes[a].assetId, targetId: nodes[b].assetId });
  }

  // A 主动连 B 至 F，B 反向命中 A，G 再连入，H 独立。
  for (let i = 1; i <= 5; i++) link(0, i);
  link(1, 0);
  link(6, 0);
  link(0, 0);

  // 从第 9 份起按 12 份一组串联，组员连接组首和前一位。
  for (let i = 8; i < nodes.length; i++) {
    const start = i - (i - 8) % 12;
    if (i === start) {
      link(i, i === 8 ? 2 : i - 12);
    } else {
      link(i, start);
      if (i > start + 1) link(i, i - 1);
    }
  }
  return buildGraph({ nodes, edges });
}

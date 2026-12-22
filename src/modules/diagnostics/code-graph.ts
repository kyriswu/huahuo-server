export type GraphDirection = 'both' | 'callers' | 'callees' | 'references';
type SymbolNode = [kind: string, name: string, qualifiedName: string, path: string, line: number, endLine: number];
type SymbolEdge = [from: number, to: number, kind: string, line: number];
export interface CodeGraph { nodes: SymbolNode[]; edges: SymbolEdge[] }

const edgeLabels: Record<string,string> = {
  calls:'调用', references:'引用', imports:'导入', instantiates:'实例化',
  implements:'实现', extends:'继承', contains:'包含',
};

export function parseCodeGraph(raw: unknown, files: Map<string,string[]>): CodeGraph {
  const value = raw as Partial<CodeGraph> | null;
  if (!value || !Array.isArray(value.nodes) || !Array.isArray(value.edges) ||
      value.nodes.length > 150_000 || value.edges.length > 600_000) throw Error('CODE_GRAPH_INVALID');
  for (const node of value.nodes) {
    if (!Array.isArray(node) || node.length !== 6) throw Error('CODE_GRAPH_INVALID');
    const [kind,name,qualified,path,line,endLine] = node;
    if (![kind,name,qualified,path].every(v=>typeof v==='string') ||
        !Number.isInteger(line) || !Number.isInteger(endLine) || line<1 || endLine<line ||
        line>(files.get(path)?.length??0)) throw Error('CODE_GRAPH_INVALID');
  }
  for (const edge of value.edges) {
    if (!Array.isArray(edge) || edge.length !== 4) throw Error('CODE_GRAPH_INVALID');
    const [from,to,kind,line] = edge;
    if (!Number.isInteger(from)||from<0||from>=value.nodes.length||!Number.isInteger(to)||to<0||to>=value.nodes.length||
        !Object.hasOwn(edgeLabels,kind)||!Number.isInteger(line)||line<0) throw Error('CODE_GRAPH_INVALID');
  }
  return {nodes:value.nodes,edges:value.edges};
}

function symbols(graph: CodeGraph, term: string, prefix: string, limit: number) {
  const needle = term.toLowerCase();
  const candidates: {index:number;score:number}[] = [];
  for (const [index,node] of graph.nodes.entries()) {
    if (!node[3].startsWith(prefix)) continue;
    const name=node[1].toLowerCase(),qualified=node[2].toLowerCase();
    let score = name===needle?100:qualified===needle?90:name.includes(needle)?50:qualified.includes(needle)?25:0;
    if (!score) continue;
    if (node[0]==='import') score-=15;
    if (node[0]==='file') score-=10;
    candidates.push({index,score});
  }
  return candidates.sort((a,b)=>b.score-a.score).slice(0,limit).map(x=>x.index);
}

function place(node: SymbolNode, line=node[4]) {
  return node[3]+':'+line+' '+node[0]+' '+node[1];
}

export function graphHints(graph: CodeGraph | undefined, term: string, prefix: string, limit=4) {
  if (!graph) return [];
  return symbols(graph,term,prefix,limit).map(index=>place(graph.nodes[index]!));
}

export function exploreGraph(graph: CodeGraph, symbol: string, prefix: string, direction: GraphDirection) {
  const found = symbols(graph,symbol,prefix,5);
  if (!found.length) return 'CodeGraph 中未找到该符号，可改查源码字面量或缩小路径。';
  const selected = new Set(found);
  const participates = ([from,to,kind]:SymbolEdge) => {
    if (direction==='callers') return kind==='calls' && selected.has(to);
    if (direction==='callees') return kind==='calls' && selected.has(from);
    if (direction==='references') return kind!=='contains' && (selected.has(from)||selected.has(to));
    return selected.has(from)||selected.has(to);
  };
  const rank = (kind:string) => kind==='calls'?0:kind==='contains'?3:kind==='imports'?2:1;
  const related=graph.edges.filter(participates).sort((a,b)=>rank(a[2])-rank(b[2]));
  const definitions=found.map(index=>{
    const node=graph.nodes[index]!;
    return place(node)+'（至 '+node[5]+' 行）';
  });
  const relationships=related.slice(0,18).map(([from,to,kind,line])=>
    place(graph.nodes[from]!,line||graph.nodes[from]![4])+' ——'+edgeLabels[kind]+'→ '+place(graph.nodes[to]!),
  );
  return [
    'CodeGraph 符号定义：',...definitions,
    '静态代码关系，可打开对应源码继续核对：',...relationships,
    ...(related.length>relationships.length?['另有 '+(related.length-relationships.length)+' 条关系，可限定符号或文件继续查询。']:[]),
    ...(!relationships.length?['未找到该方向的关系。']:[]),
  ].join('\n');
}

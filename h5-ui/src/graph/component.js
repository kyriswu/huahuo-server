import { createAssetGraphView } from './view.js';
import { compactGraph, reuseGraphLayout } from './topology.js';
import { buildGraph } from './model.js';

/** Mount the same graph component when the host supplies real assets directly. */
export function mountAssetGraph(container,data={nodes:[],edges:[]},options={}) {
  let current=data,overview,focus=null,overviewState=null,offset=0,destroyed=false;
  function showFocus(){
    const center=current.nodes.find(node=>node.assetId===focus);
    if(!center)return;
    const all=current.edges.filter(edge=>edge.sourceId===focus||edge.targetId===focus);
    all.sort((a,b)=>(b.displayPriority??2)-(a.displayPriority??2));
    const unique = buildGraph({nodes:current.nodes, edges:all}).edges.map(({a,b,evidence,displayPriority})=>({
      sourceId:current.nodes[a].assetId,targetId:current.nodes[b].assetId,evidence,displayPriority,
    }));
    const edges=unique.slice(0,offset+20),ids=new Set([focus]);
    for(const edge of edges){ids.add(edge.sourceId);ids.add(edge.targetId);}
    const byId=new Map(current.nodes.map(node=>[node.assetId,node]));
    const nodes=[...ids].map(id=>byId.get(id));
    const hasMore=offset+20<unique.length;
    view.present({nodes,edges,relatedAssetCount:unique.length,hasMore,edgesTruncated:hasMore,nodesTruncated:hasMore},
      focus,offset ? {append:true} : null);
  }
  const view=createAssetGraphView(container,{
    ...options,
    onSearch(term){return Promise.resolve(current.nodes.filter(node=>node.title.toLowerCase().includes(term.toLowerCase())||(node.excerpt??'').toLowerCase().includes(term.toLowerCase())).slice(0,30));},
    onFocus(assetId){
      if(focus===null)overviewState=view.snapshot();
      focus=assetId;offset=0;showFocus();
    },
    onMore(){if(focus!==null){offset+=20;showFocus();}},
    onOverview(){
      focus=null;view.present(overview,null,overviewState);overviewState=null;
    },
  });
  function setData(next){
    if(destroyed)return;
    const previous=overview?.topology;
    const saved=focus===null&&overview?view.snapshot():null;
    current=next;focus=null;overviewState=null;offset=0;
    if(next.nodes.length>100||next.edges.length>200){
      const nodes=next.nodes.slice(0,100),ids=new Set(nodes.map(node=>node.assetId));
      const edges=next.edges.filter(edge=>ids.has(edge.sourceId)&&ids.has(edge.targetId)).slice(0,200);
      const topology=compactGraph(next);
      reuseGraphLayout(topology,previous);
      overview={...next,nodes,edges,topology,metadata:new Map(next.nodes.map(node=>[node.assetId,node]))};
    }else overview=next;
    view.present(overview,null,overview.topology?.seed?saved:null);
  }
  function destroy(){
    if(destroyed)return;
    destroyed=true;current=overview=overviewState=null;view.destroy();
  }
  try{setData(data);}catch(error){destroy();throw error;}
  return {setData,destroy};
}

import { createAssetGraphView } from './view.js';
import { compactGraph } from './topology.js';

/** Mount the same graph component when the host supplies real assets directly. */
export function mountAssetGraph(container,data={nodes:[],edges:[]},options={}) {
  let current=data,overview,focus=null,overviewState=null,offset=0,destroyed=false;
  function showFocus(){
    const center=current.nodes.find(node=>node.assetId===focus);
    if(!center)return;
    const all=current.edges.filter(edge=>edge.sourceId===focus||edge.targetId===focus);
    all.sort((a,b)=>(b.displayPriority??2)-(a.displayPriority??2));
    const edges=all.slice(offset,offset+20),ids=new Set([focus]);
    for(const edge of edges){ids.add(edge.sourceId);ids.add(edge.targetId);}
    const nodes=current.nodes.filter(node=>ids.has(node.assetId));
    const hasMore=offset+20<all.length;
    view.present({nodes,edges,hasMore,edgesTruncated:hasMore,nodesTruncated:hasMore},focus);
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
      if(previous?.layout?.xy){
        const index=new Map(previous.ids.map((id,i)=>[id,i]));
        const seed=new Float32Array(topology.ids.length*2).fill(NaN);
        let overlap=0;
        topology.ids.forEach((id,i)=>{
          const j=index.get(id);
          if(j!==undefined){seed[i*2]=previous.layout.xy[j*2];seed[i*2+1]=previous.layout.xy[j*2+1];overlap++;}
        });
        if(overlap)topology.seed=seed;
      }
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

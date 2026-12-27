import { expect,it } from 'vitest';
import { nextBrowsePosition, browseFlight, browsePlan, paintExploreLabels } from '../../shared-ui/asset-graph/sphere-explore.js';
import { adjacency } from '../../shared-ui/asset-graph/layout-core.js';
import { matrix,rotate,identity,lens } from '../../shared-ui/asset-graph/sphere.js';

it('逐条浏览按资产创建顺序前进，到最早一条后回到最新，跳过已隐藏资产',()=>{
  const order=[2,0,3,1];
  expect(nextBrowsePosition(order,order.length,new Set())).toBe(3);
  expect(nextBrowsePosition(order,3,new Set([3]))).toBe(1);
  expect(nextBrowsePosition(order,0,new Set())).toBe(3);
  expect(nextBrowsePosition([0],0,new Set())).toBe(0);
  expect(nextBrowsePosition([0],0,new Set([0]))).toBe(-1);
});

it('逐条浏览优先真实高档位关联，端点分得开才补第二条，也能展示无关联资产',()=>{
  const stars=[[0,0,1],[.8,0,.6],[0,-.6,.8],[.79,.08,Math.sqrt(1-.79**2-.08**2)],[0,0,-1],[-.6,.2,Math.sqrt(.6)]]
    .map(normal=>({normal,shell:1}));
  const topology={ends:[0,1,0,2,0,3,0,4,2,5],priorities:[3,2,2,3,3]};
  const data=adjacency(stars.length,topology.ends);
  const start={orientation:identity,scale:1,weight:0};
  const bounds={width:390,base:180,centerY:280,bottom:585};
  const plan=browsePlan(start,0,topology,data,stars,new Set(),bounds);
  expect(plan.neighbors.map(item=>item.id)).toEqual([1,2]);
  const hidden=browsePlan(start,0,topology,data,stars,new Set([2]),bounds);
  expect(hidden.neighbors.map(item=>item.id)).toEqual([1]);
  expect(browsePlan(start,4,topology,data,stars,new Set(),bounds).neighbors).toEqual([]);
});

it('逐条浏览聚焦让同一真实关联的两端同时进入手机屏内',()=>{
  const a={normal:[.8,0,.6],shell:1}, b={normal:[-.6,.5,Math.sqrt(.39)],shell:.97};
  const flight=browseFlight({orientation:identity,scale:5,weight:0},a,b,{width:320,base:145,centerY:230,bottom:470});
  expect(flight.at(0).scale).toBe(5);
  expect(flight.at(1).weight).toBeCloseTo(.68);
  for (const p of [a,b]) {
    const [x,y,z]=rotate(p.normal,matrix(flight.end.orientation));
    const r=145*flight.end.scale*lens(z)*p.shell;
    expect(z).toBeGreaterThan(0);
    expect(Math.abs(x*r)).toBeLessThanOrEqual(142.00001);
    expect(230+y*r).toBeLessThan(430);
  }
});

it('聚焦百字标题时省略长文，靠边时保留文字并复用文字测量结果',()=>{
  let name='',measures=0;
  const ctx={
    save(){}, restore(){}, fillRect(){}, createLinearGradient:()=>({addColorStop(){}}),
    measureText(value){ measures++; return {width:value.length*13}; },
    fillText(text){ name=text; },
  };
  const asset={title:'老街夜拍路线'.repeat(25)};
  const p={id:1,x:0,y:365,view:[0,0,1]};
  const draw=()=>paintExploreLabels(ctx,[{p,asset,alpha:1,primary:true}],{width:320,bottom:370});
  const [box]=draw();
  expect(name.endsWith('…')).toBe(true);
  expect(box.l).toBeGreaterThanOrEqual(5);
  expect(box.b).toBeLessThan(370);
  const before=measures;
  p.x=315;
  expect(draw()[0].r).toBeLessThanOrEqual(315);
  expect(measures).toBe(before);
  asset.title='新标题';
  draw();
  expect(name).toBe('新标题');
});

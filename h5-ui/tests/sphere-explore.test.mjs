import { expect,it } from 'vitest';
import { nextEchoEdge, revealPoints, echoFlight } from '../src/graph/sphere-explore.js';
import { matrix,rotate,identity,lens } from '../src/graph/sphere.js';

it('显影至多三个正面资产，相互留白且不选择暗处或屏外节点',()=>{
  const points = [[90,90,1],[250,220,.9],[130,330,.8],[94,96,.5],[150,120,-1],[-6,230,1],[200,220,.9]]
    .map(([x,y,z],id)=>({id,x,y,view:[0,0,z],hub:id===4}));
  const result = revealPoints(points,{width:340,centerY:210,bottom:415,radius:160},id=>id===6?.1:1);
  expect(result).toHaveLength(3);
  expect(result.every(id=>[0,1,2,3].includes(id))).toBe(true);
  expect(result.filter(id=>id===0||id===3)).toHaveLength(1);
});

it('回声优先较新的关联，跳过播放过的、不可见端点和无法同屏的对跖边',()=>{
  const stars = [[0,0,1],[.8,0,.6],[-.8,0,-.6],[0,.8,.6]].map(normal=>({normal}));
  const topology={ids:['a','b','c','d'],ends:[0,1,1,2,0,3,1,3],priorities:[2,3,1,2]};
  expect(nextEchoEdge(topology,stars,new Set(),new Set())).toBe(2);
  expect(nextEchoEdge(topology,stars,new Set(),new Set([2]))).toBe(3);
  expect(nextEchoEdge(topology,stars,new Set([3]),new Set([0]))).toBe(null);
  expect(nextEchoEdge({ids:['a'],ends:[],priorities:[]},stars,new Set(),new Set())).toBe(null);
});

it('回声聚焦让同一真实关联的两端同时进入手机屏内',()=>{
  const a={normal:[.8,0,.6],shell:1}, b={normal:[-.6,.5,Math.sqrt(.39)],shell:.97};
  const flight=echoFlight({orientation:identity,scale:5,weight:0},a,b,{width:320,base:145,centerY:230,bottom:470});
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

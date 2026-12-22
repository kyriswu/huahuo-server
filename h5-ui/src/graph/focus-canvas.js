import { bindGestures } from './gestures.js';
import { clamp, pathDistance } from './sphere.js';
import { drawArc, drawLight, focusArc, focusPositions, focusTerrain } from './focus-art.js';

// 关系图只取首次返回的点，续页仅扩展清单。选中后续行时按需显示这一份资产。
const contains = (box,x,y) => Math.abs(x-box.x)<box.rx && Math.abs(y-box.y)<box.ry;

function labelsFor(ctx, points, active, graph, width, height) {
  const labels = [];
  for (const p of points) {
    if (p.rank && (active?.rank ? p!==active : p.rank>4 || height<362)) continue;
    if (p.x<0 || p.x>width || p.y<0 || p.y>height) continue;
    const primary = !p.rank || p===active;
    const font = (primary?'500 14':'400 13')+'px -apple-system, "PingFang SC", system-ui, sans-serif';
    ctx.font = font;
    const limit = Math.min(width-24, width*(!p.rank ? .66 : .4));
    const chars = Array.from(graph.nodes[p.id].title);
    const full = chars.length;
    if (chars.length>28) chars.length=28;
    const text = () => chars.join('')+(chars.length<full?'…':'');
    while (chars.length && ctx.measureText(text()).width>limit) chars.pop();
    const title = text(), rx = ctx.measureText(title).width/2 + 5;
    const x = clamp(p.x,rx+7,width-rx-7);
    const offset = primary ? 24 : 20;
    const above = p.rank && p.y<points[0].y;
    for (const direction of above ? [-1,1] : [1,-1]) {
      const y = p.y+direction*offset;
      if (y<11 || y>height-11) continue;
      if (labels.some(b=>Math.abs(x-b.x)<rx+b.rx && Math.abs(y-b.y)<25)) continue;
      if (p!==active && active && Math.abs(x-active.x)<rx+7 && Math.abs(y-active.y)<17) continue;
      labels.push({point:p,title,font,x,y,rx,ry:12,primary});
      break;
    }
  }
  return labels;
}

export function createFocusCanvas(canvas, graph, center, events, recenter, camera, partial, initiallySuspended = false) {
  const ctx = canvas.getContext('2d');
  const terrain = focusTerrain(canvas.ownerDocument);
  const neighbors = graph.neighbors[center];
  const size = neighbors.length+1;
  const positions = focusPositions(partial ? Math.max(4,size+1) : size);
  const initial = positions.slice(0,size).map(([u,v],rank)=>({
    id:rank ? neighbors[rank-1] : center, rank, u, v, x:0, y:0,
  }));
  let points = initial;
  const edges = new Map();
  function extend(next) {
    for (let i=edges.size; i<next.edges.length; i++) {
      const edge = next.edges[i];
      edges.set(edge.a===center ? edge.b : edge.a,edge);
    }
    graph = next;
  }
  extend(graph);
  const offsets = camera?.offsets ?? new Map();
  let scale = camera?.scale ?? 1, dx = camera?.dx ?? 0, dy = camera?.dy ?? 0;
  let width=0, height=0, density=0, frame=null, active=null, labels=[], paths=[];
  let suspended = initiallySuspended;

  function schedule() {
    if (!suspended && frame === null) frame = globalThis.requestAnimationFrame(draw);
  }

  function resize() {
    if (suspended) return;
    const w=canvas.clientWidth, h=canvas.clientHeight, d=Math.min(3,globalThis.devicePixelRatio||1);
    if (!w || !h || (width===w && height===h && density===d)) return;
    width=w; height=h; density=d;
    canvas.width=Math.round(w*d);
    canvas.height=Math.round(h*d);
    ctx.setTransform(d,0,0,d,0,0);
    draw();
  }

  function draw() {
    if (frame!==null) globalThis.cancelAnimationFrame(frame);
    frame=null;
    if (suspended || !width || !height) return;
    ctx.clearRect(0,0,width,height);
    ctx.drawImage(terrain,0,0,width,height);
    const w = Math.min(width,Math.max(300,height*1.25)), h = Math.min(height,width*1.32);
    for (const p of points) {
      const shift = offsets.get(graph.nodes[p.id].assetId);
      p.x=width/2+((p.u-.5)*w+(shift?.x??0))*scale+dx;
      p.y=height/2+((p.v-.5)*h+(shift?.y??0))*scale+dy;
    }
    labels=labelsFor(ctx,points,active,graph,width,height);
    paths=[];
    ctx.save();
    ctx.beginPath();
    ctx.rect(0,0,width,height);
    for (const {x,y,rx,ry} of labels) ctx.rect(x-rx,y-ry+2,rx*2,ry*2-4);
    ctx.clip('evenodd');
    for (const p of points) {
      if (!p.rank || (p.rank>4 && p!==active)) continue;
      const path=focusArc(points[0],p,p.rank);
      drawArc(ctx,path,p===active,active?.rank && p!==active);
      paths.push({edge:edges.get(p.id),path});
    }
    ctx.restore();
    for (const p of points) drawLight(ctx,p,active,labels.some(b=>contains(b,p.x,p.y)));
    ctx.textAlign='center';
    ctx.textBaseline='middle';
    for (const box of labels) {
      ctx.font=box.font;
      ctx.fillStyle=box.primary?'#ffddb9':'#e9e4de';
      ctx.fillText(box.title,box.x,box.y);
    }
    recenter.hidden = scale===1 && !dx && !dy && !offsets.size;
  }

  function fit() {
    dx=dy=0; scale=1;
    offsets.clear();
    schedule();
  }

  function zoom(value,x,y) {
    const next=clamp(value,.65,4);
    dx+=(x-width/2-dx)*(1-next/scale);
    dy+=(y-height/2-dy)*(1-next/scale);
    scale=next;
    schedule();
  }

  const unbind=bindGestures(canvas,{
    get scale(){return scale;},
    selectEdges:events.selectEdges,
    hitNode(x,y) {
      let hit=null, distance=19;
      for (const p of points) {
        const d=Math.hypot(p.x-x,p.y-y);
        if (d<distance) { hit=p; distance=d; }
      }
      return labels.find(box=>contains(box,x,y))?.point ?? hit;
    },
    hitEdge(x,y) {
      let hit=null, distance=6;
      for (const {edge,path} of paths) {
        const d=pathDistance(path,x,y);
        if (d<distance) { hit=edge; distance=d; }
      }
      return hit;
    },
    move(point,x,y) {
      if (point) {
        const key=graph.nodes[point.id].assetId;
        const shift=offsets.get(key)??{x:0,y:0};
        offsets.set(key,{x:shift.x+x/scale,y:shift.y+y/scale});
      } else { dx+=x; dy+=y; }
      schedule();
    },
    pinch(before,after,value) {
      zoom(value,before.x,before.y);
      dx+=after.x-before.x;
      dy+=after.y-before.y;
    },
    zoom, tap:events.tap,
  });
  const observer=new globalThis.ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  return {
    get nodes(){return graph.nodes.map((_,id)=>({id}));},
    resize,fit,
    setSuspended(value) {
      if (suspended === value) return;
      suspended = value;
      if (suspended) {
        if (frame !== null) globalThis.cancelAnimationFrame(frame);
        frame = null;
      } else {
        resize();
        schedule();
      }
    },
    append:extend,
    select(id,locate) {
      points=initial;
      active=points.find(p=>p.id===id)??null;
      if (id!==null && !active && edges.has(id)) {
        const [u,v] = positions[size] ?? [.25,.7];
        active={id,rank:size,u,v,x:0,y:0};
        points=[...initial,active];
      }
      if (locate) fit();
      schedule();
    },
    snapshot:()=>({scale,dx,dy,offsets:new Map(offsets)}),
    destroy(){
      observer.disconnect();
      unbind();
      if (frame!==null) globalThis.cancelAnimationFrame(frame);
      ctx.clearRect(0,0,width,height);
    },
  };
}

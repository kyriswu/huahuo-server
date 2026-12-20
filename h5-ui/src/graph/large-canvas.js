import { bindGestures } from './gestures.js';
import { loadLayout, saveLayout } from './layout-cache.js';

const {Worker,URL,setTimeout,clearTimeout,performance}=globalThis;
const clamp=(v,a,b)=>Math.min(b,Math.max(a,v));
const maxScale=3.2,cellSize=192,nearEdgeLimit=6000;

function program(gl,vertex,fragment) {
  function shader(kind,source){
    const s=gl.createShader(kind);
    gl.shaderSource(s,source);gl.compileShader(s);
    if(!gl.getShaderParameter(s,gl.COMPILE_STATUS)){const reason=gl.getShaderInfoLog(s);gl.deleteShader(s);throw Error('GRAPH_SHADER '+reason);}
    return s;
  }
  const vs=shader(gl.VERTEX_SHADER,vertex),fs=shader(gl.FRAGMENT_SHADER,fragment),p=gl.createProgram();
  gl.attachShader(p,vs);gl.attachShader(p,fs);gl.linkProgram(p);
  gl.deleteShader(vs);gl.deleteShader(fs);
  if(!gl.getProgramParameter(p,gl.LINK_STATUS)){const reason=gl.getProgramInfoLog(p);gl.deleteProgram(p);throw Error('GRAPH_SHADER '+reason);}
  return p;
}
const cameraGL=`uniform vec2 center; uniform vec2 size; uniform float scale; uniform float cutoff; uniform float selected;
vec4 project(vec2 p){return vec4((p-center)*scale*2.0/size*vec2(1.0,-1.0),0.0,1.0);}`;
const nodeVertex=`#version 300 es
layout(location=0) in vec2 position;layout(location=1) in float degree;
${cameraGL}
uniform float density;out float opacity;out float highlighted;
void main(){
 float id=float(gl_VertexID);
 gl_Position=degree<0.0||id>=cutoff?vec4(3.0,3.0,0.0,1.0):project(position);
 highlighted=id==selected?1.0:0.0;
 float lod=mix(.30,1.0,smoothstep(.035,.45,scale));
 opacity=(selected<0.0||highlighted>0.0?1.0:0.48)*mix(.68,1.0,lod);
 float radius=0.6+(1.3+24.0*max(0.0,degree)/(max(0.0,degree)+21.0))*sqrt(scale);
 gl_PointSize=density*2.0*(max(.65,radius*lod)+highlighted*2.0);
}`;
const nodeFragment=`#version 300 es
precision highp float;in float opacity;in float highlighted;out vec4 color;
void main(){float d=length(gl_PointCoord-vec2(.5));if(d>.5)discard;color=vec4(vec3(mix(.70,.95,highlighted)),opacity*(1.0-smoothstep(.43,.5,d)));}`;
const edgeVertex=`#version 300 es
layout(location=0) in vec2 position;layout(location=1) in float distanceAlong;layout(location=2) in float rank;
layout(location=3) in vec2 endpoints;
${cameraGL}
out float along;flat out float shown;flat out float highlighted;
void main(){gl_Position=project(position);along=distanceAlong*scale;shown=rank<cutoff?1.0:0.0;highlighted=(selected==endpoints.x||selected==endpoints.y)?1.0:0.0;}`;
const edgeFragment=`#version 300 es
precision highp float;in float along;flat in float shown;flat in float highlighted;uniform float dashed;uniform float hasSelection;out vec4 color;
void main(){if(shown<.5||(dashed>.5&&mod(along,7.0)>4.0))discard;color=vec4(vec3(mix(.35,.74,highlighted)),hasSelection>.5&&highlighted<.5?.30:.80);}`;

export function createLargeCanvas(canvas,topology,events,{camera,metadata,onLabels,onUnavailable}={}) {
  const doc=canvas.ownerDocument;
  const gpu=doc.createElement('canvas');
  gpu.style.pointerEvents='none';gpu.setAttribute('aria-hidden','true');
  canvas.before(gpu);
  const gl=gpu.getContext('webgl2',{alpha:true,antialias:false,preserveDrawingBuffer:false});
  const ctx=canvas.getContext('2d');
  if(!gl||!ctx){if(import.meta.env.DEV)globalThis.console.warn('Graph WebGL2 unavailable');gpu.remove();return null;}
  let np,ep;
  try{np=program(gl,nodeVertex,nodeFragment);ep=program(gl,edgeVertex,edgeFragment);}
  catch(error){if(import.meta.env.DEV)globalThis.console.warn(error);gpu.remove();return null;}
  const points=gl.createBuffer();
  const farBuffers=[gl.createBuffer(),gl.createBuffer()],nearBuffers=[gl.createBuffer(),gl.createBuffer()];
  const {ids,ends,priorities}=topology,count=ids.length,edgeCount=priorities.length;
  const degrees=new Uint32Array(count),growth=new Uint32Array(count+1);
  for(let e=0;e<edgeCount;e++){
    const a=ends[e*2],b=ends[e*2+1];degrees[a]++;degrees[b]++;growth[Math.max(a,b)+1]++;
  }
  for(let i=1;i<growth.length;i++)growth[i]+=growth[i-1];
  let xy,offsets,links,grid=new Map(),hidden=new Set(),worker=null;
  let width=0,height=0,density=1,cx=0,cy=0,scale=1,minScale=.001,fitScale=1,fitted=true;
  let selected=null,hovered=null,frame=null,motionTimer=null,moving=false,disposed=false;
  let playing=false,elapsed=Infinity,last=0,cutoff=count;
  const started=performance.now();let firstPaint=true;const intervals=[],drawTimes=[];
  let renderedEdges=[],nearEdges=[],nearDirty=true,farDirty=true;
  let farCounts=[0,0],nearCounts=[0,0],pendingLocate=null,dragged=false;
  const labelWidths=new Map();
  const farEdges=[];
  // Prefer direct links in the distant view, while keeping every real node.
  for(let type=0;type<2;type++){
    const step=Math.max(1,Math.ceil(edgeCount/3500));
    for(let i=0;i<edgeCount;i+=step)if((priorities[i]===1)===(type===1))farEdges.push(i);
  }

  function schedule(){if(!disposed&&!doc.hidden&&xy&&width&&height&&frame===null)frame=globalThis.requestAnimationFrame(draw);}
  function uniforms(p){
    gl.useProgram(p);
    gl.uniform2f(gl.getUniformLocation(p,'center'),cx,cy);
    gl.uniform2f(gl.getUniformLocation(p,'size'),width,height);
    gl.uniform1f(gl.getUniformLocation(p,'scale'),scale);
    gl.uniform1f(gl.getUniformLocation(p,'cutoff'),cutoff);
    gl.uniform1f(gl.getUniformLocation(p,'selected'),hovered??selected??-1);
  }
  function rebuildGrid(){
    grid=new Map();
    for(let i=0;i<count;i++){
      if(hidden.has(i))continue;
      const key=Math.floor(xy[i*2]/cellSize)+','+Math.floor(xy[i*2+1]/cellSize);
      const row=grid.get(key);if(row)row.push(i);else grid.set(key,[i]);
    }
  }
  function inBox(left,top,right,bottom,limit=Infinity){
    const result=[],x0=Math.floor(left/cellSize),x1=Math.floor(right/cellSize),
      y0=Math.floor(top/cellSize),y1=Math.floor(bottom/cellSize);
    function collect(row){
      for(const i of row){
        if(xy[i*2]>=left&&xy[i*2]<=right&&xy[i*2+1]>=top&&xy[i*2+1]<=bottom&&!hidden.has(i)){
          result.push(i);if(result.length>=limit)return true;
        }
      }
      return false;
    }
    if((x1-x0+1)*(y1-y0+1)>grid.size*1.5){
      for(const row of grid.values())if(collect(row))break;
    }else{
      outer:for(let x=x0;x<=x1;x++)for(let y=y0;y<=y1;y++){const row=grid.get(x+','+y);if(row&&collect(row))break outer;}
    }
    return result;
  }
  function visiblePoints(limit){
    const hw=(width/2+36)/scale,hh=(height/2+36)/scale;
    return inBox(cx-hw,cy-hh,cx+hw,cy+hh,limit);
  }
  function screen(i){return {x:width/2+(xy[i*2]-cx)*scale,y:height/2+(xy[i*2+1]-cy)*scale};}
  function nodeRadius(i){return .6+(1.3+24*degrees[i]/(degrees[i]+21))*Math.sqrt(scale);}
  function getBounds(){
    if(!count)return {x:0,y:0,fit:1};
    let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity;
    for(let i=0;i<count;i++){const x=xy[i*2],y=xy[i*2+1];l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);}
    return {x:(l+r)/2,y:(t+b)/2,fit:clamp(Math.min((width-30)/Math.max(1,r-l),(height-30)/Math.max(1,b-t)),.0001,1.45)};
  }
  function scaleChanged(show=false){events.zoom(Math.log(scale/minScale)/Math.log(maxScale/minScale)*100,Math.round(scale*100),show);schedule();}
  function fit(){
    if(!xy)return;
    const b=getBounds();fitScale=b.fit;minScale=Math.max(.00005,b.fit/2);
    cx=b.x;cy=b.y;scale=b.fit;fitted=true;nearDirty=true;scaleChanged();
  }
  function setPositions(next,final=false){
    if(disposed)return;
    const first=!xy;xy=next;
    const packed=new Float32Array(count*3);
    for(let i=0;i<count;i++){packed[i*3]=xy[i*2];packed[i*3+1]=xy[i*2+1];packed[i*3+2]=hidden.has(i)?-1:degrees[i];}
    gl.bindBuffer(gl.ARRAY_BUFFER,points);gl.bufferData(gl.ARRAY_BUFFER,packed,gl.DYNAMIC_DRAW);
    rebuildGrid();nearDirty=farDirty=true;
    if(first||fitted){
      fit();
      if(first&&camera?.large){cx=camera.cx;cy=camera.cy;scale=clamp(camera.scale,minScale,maxScale);fitted=camera.fitted;scaleChanged();}
    }
    if(pendingLocate!==null){const i=pendingLocate;pendingLocate=null;cx=xy[i*2];cy=xy[i*2+1];zoom(Math.max(scale,1.1));}
    if(final&&topology.key)void saveLayout(topology.key,xy);
    schedule();
  }
  function resize(){
    if(disposed)return;
    const box=canvas.getBoundingClientRect(),d=Math.min(2,globalThis.devicePixelRatio||1);
    if(width===box.width&&height===box.height&&density===d)return;
    width=box.width;height=box.height;density=d;
    for(const surface of [canvas,gpu]){surface.width=Math.round(width*d);surface.height=Math.round(height*d);}
    ctx.setTransform(d,0,0,d,0,0);gl.viewport(0,0,gpu.width,gpu.height);
    if(fitted)fit();else schedule();
  }
  function motion(){
    moving=true;nearDirty=true;clearTimeout(motionTimer);
    motionTimer=setTimeout(()=>{moving=false;nearDirty=true;schedule();},110);schedule();
  }
  function zoom(target,x=width/2,y=height/2){
    const next=clamp(target,minScale,maxScale);
    cx+=(x-width/2)*(1/scale-1/next);cy+=(y-height/2)*(1/scale-1/next);
    scale=next;fitted=false;motion();scaleChanged(true);
  }
  function near(){
    if(!offsets||!links)return farEdges;
    const local=visiblePoints(3500),seen=new Set();
    for(const a of local){
      for(let i=offsets[a];i<offsets[a+1]&&seen.size<nearEdgeLimit;i++){
        const e=links[i],b=ends[e*2]===a?ends[e*2+1]:ends[e*2];
        if(!hidden.has(b))seen.add(e);
      }
      if(seen.size>=nearEdgeLimit)break;
    }
    return [...seen];
  }
  function updateEdges(which,buffers){
    return [false,true].map((dashed,index)=>{
      const rows=which.filter(e=>(priorities[e]===1)===dashed&&!hidden.has(ends[e*2])&&!hidden.has(ends[e*2+1]));
      const vertices=new Float32Array(rows.length*12);
      for(let i=0;i<rows.length;i++){
        const e=rows[i],a=ends[e*2],b=ends[e*2+1],rank=Math.max(a,b),offset=i*12;
        const x=xy[a*2],y=xy[a*2+1],u=xy[b*2],v=xy[b*2+1];
        vertices.set([x,y,0,rank,a,b,u,v,Math.hypot(u-x,v-y),rank,a,b],offset);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER,buffers[index]);gl.bufferData(gl.ARRAY_BUFFER,vertices,gl.DYNAMIC_DRAW);
      return rows.length*2;
    });
  }
  function paintEdges(buffers,counts){
    for(const [index,buffer] of buffers.entries()){
      gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
      for(const [i,n,offset] of [[0,2,0],[1,1,8],[2,1,12],[3,2,16]]){
        gl.enableVertexAttribArray(i);gl.vertexAttribPointer(i,n,gl.FLOAT,false,24,offset);
      }
      gl.uniform1f(gl.getUniformLocation(ep,'dashed'),index);
      gl.drawArrays(gl.LINES,0,counts[index]);
    }
  }
  function draw(time){
    const drawStarted=performance.now();
    frame=null;if(disposed||!xy||!width||!height||doc.hidden)return;
    const interval=time-last,dt=Math.min(40,Math.max(0,interval));last=time;
    if(import.meta.env.DEV&&playing&&interval>0&&interval<250)intervals.push(interval);
    if(playing){elapsed+=dt;const next=Math.min(count,Math.ceil(elapsed/9000*count));cutoff=next;
      events.stats({count:cutoff,links:growth[cutoff]});if(cutoff===count){playing=false;events.play(false,true);if(import.meta.env.DEV&&intervals.length){const p95=values=>values.sort((a,b)=>a-b)[Math.floor((values.length-1)*.95)];globalThis.console.info('Graph playback performance '+JSON.stringify({frames:intervals.length,meanIntervalMs:intervals.reduce((a,b)=>a+b,0)/intervals.length,p95IntervalMs:p95(intervals),p95DrawMs:drawTimes.length?p95(drawTimes):0}));}}}
    const nearMode=scale>Math.max(.12,fitScale*3)&&!moving;
    if(farDirty){farCounts=updateEdges(farEdges,farBuffers);farDirty=false;}
    if(nearMode&&nearDirty){nearEdges=near();nearCounts=updateEdges(nearEdges,nearBuffers);nearDirty=false;}
    renderedEdges=nearMode?nearEdges:farEdges;
    gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
    uniforms(ep);gl.uniform1f(gl.getUniformLocation(ep,'hasSelection'),Number((hovered??selected)!==null));
    paintEdges(nearMode?nearBuffers:farBuffers,nearMode?nearCounts:farCounts);
    uniforms(np);gl.uniform1f(gl.getUniformLocation(np,'density'),density);
    gl.bindBuffer(gl.ARRAY_BUFFER,points);
    gl.enableVertexAttribArray(0);gl.vertexAttribPointer(0,2,gl.FLOAT,false,12,0);
    gl.enableVertexAttribArray(1);gl.vertexAttribPointer(1,1,gl.FLOAT,false,12,8);
    gl.disableVertexAttribArray(2);gl.disableVertexAttribArray(3);gl.drawArrays(gl.POINTS,0,count);
    ctx.clearRect(0,0,width,height);
    const highlighted=hovered??selected;
    let candidates=nearMode&&scale>=.45?visiblePoints(120):[];
    if(highlighted!==null)candidates=[highlighted,...candidates.filter(i=>i!==highlighted)];
    const boxes=[],missing=[];
    ctx.font='12px -apple-system, PingFang SC, sans-serif';ctx.textAlign='center';ctx.textBaseline='top';
    for(const i of candidates){
      if(i>=cutoff||hidden.has(i))continue;
      const p=screen(i),r=nodeRadius(i);
      if(p.x<0||p.x>width||p.y<0||p.y>height)continue;
      if(i===highlighted){ctx.beginPath();ctx.arc(p.x,p.y,r+4,0,Math.PI*2);ctx.strokeStyle='#b3b3b3';ctx.stroke();}
      const title=metadata?.get(ids[i])?.title;
      if(!title){if(missing.length<60)missing.push(ids[i]);continue;}
      const label=Array.from(title).slice(0,15).join('');
      let w=labelWidths.get(label);if(w===undefined){w=ctx.measureText(label).width;labelWidths.set(label,w);if(labelWidths.size>600)labelWidths.delete(labelWidths.keys().next().value);}
      const box={l:p.x-w/2-3,r:p.x+w/2+3,t:p.y+r+5,b:p.y+r+20};
      if(i!==highlighted&&boxes.some(b=>box.l<b.r&&box.r>b.l&&box.t<b.b&&box.b>b.t))continue;
      boxes.push(box);ctx.fillStyle=i===highlighted?'#fff':'#c4c4c4';ctx.lineWidth=3;ctx.strokeStyle='#1d1d1d';
      ctx.strokeText(label,p.x,box.t);ctx.fillText(label,p.x,box.t);
      if(boxes.length>=80)break;
    }
    if(missing.length)onLabels?.(missing);
    if(firstPaint){firstPaint=false;if(import.meta.env.DEV)globalThis.console.info('Graph first GPU frame '+JSON.stringify({count,edgeCount,ms:performance.now()-started}));}
    if(import.meta.env.DEV&&playing)drawTimes.push(performance.now()-drawStarted);
    if(playing)schedule();
  }
  function hitNode(x,y){
    if(!xy)return null;
    const px=cx+(x-width/2)/scale,py=cy+(y-height/2)/scale,range=18/scale;
    let best=null,distance=Infinity;
    for(const i of inBox(px-range,py-range,px+range,py+range,250)){
      if(i>=cutoff)continue;
      const p=screen(i),d=Math.hypot(x-p.x,y-p.y);
      if(d<distance&&d<Math.max(8,nodeRadius(i)+4)){best={id:i};distance=d;}
    }
    return best;
  }
  function hitEdge(x,y){
    let best=null,distance=4;
    for(const e of renderedEdges){
      const a=ends[e*2],b=ends[e*2+1];
      if(a>=cutoff||b>=cutoff||hidden.has(a)||hidden.has(b))continue;
      const p=screen(a),q=screen(b),dx=q.x-p.x,dy=q.y-p.y,t=((x-p.x)*dx+(y-p.y)*dy)/(dx*dx+dy*dy);
      if(t<=0||t>=1)continue;
      const d=Math.hypot(p.x+dx*t-x,p.y+dy*t-y);
      if(d<distance){distance=d;best={a,b,displayPriority:priorities[e],evidence:topology.evidence?.get(Math.min(a,b)*count+Math.max(a,b))};}
    }
    return best;
  }
  const unbind=bindGestures(canvas,{get scale(){return scale;},hitNode,hitEdge,
    hover(point){hovered=point?.id??null;schedule();},
    move(point,dx,dy){
      if(point&&xy){
        const i=point.id,oldKey=Math.floor(xy[i*2]/cellSize)+','+Math.floor(xy[i*2+1]/cellSize);
        xy[i*2]+=dx/scale;xy[i*2+1]+=dy/scale;
        const key=Math.floor(xy[i*2]/cellSize)+','+Math.floor(xy[i*2+1]/cellSize);
        if(key!==oldKey){
          const old=grid.get(oldKey),at=old?.indexOf(i)??-1;
          if(at>=0)old.splice(at,1);
          if(old?.length===0)grid.delete(oldKey);
          const next=grid.get(key);if(next)next.push(i);else grid.set(key,[i]);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER,points);gl.bufferSubData(gl.ARRAY_BUFFER,i*12,xy.subarray(i*2,i*2+2));
        farDirty=true;dragged=true;
      }
      else{cx-=dx/scale;cy-=dy/scale;}
      fitted=false;motion();
    },release(){hovered=null;if(dragged&&topology.layout){dragged=false;void saveLayout(topology.key,xy);}schedule();},zoom,tap:events.tap});
  const observer=new globalThis.ResizeObserver(resize);observer.observe(canvas);resize();
  const visibility=()=>{if(doc.hidden&&frame!==null){globalThis.cancelAnimationFrame(frame);frame=null;}else schedule();};
  doc.addEventListener('visibilitychange',visibility);
  const lost=event=>{event.preventDefault();onUnavailable?.();};
  gpu.addEventListener('webglcontextlost',lost);
  events.stats({count,links:edgeCount});events.play(false,true);
  if(topology.layout){
    ({offsets,links}=topology.layout);setPositions(topology.layout.xy);
  }else{
    void loadLayout(topology.key,count).then(cached=>{
      const seed=cached??topology.seed;
      if(disposed)return;
      worker=new Worker(new URL('./layout-worker.js',import.meta.url),{type:'module'});
      worker.onmessage=({data})=>{
        if(disposed)return;
        if(!data.initial){offsets=data.offsets;links=data.links;topology.layout=data;worker.terminate();worker=null;if(import.meta.env.DEV)globalThis.console.info('Graph layout ready '+JSON.stringify({count,edgeCount,ms:performance.now()-started,heapMiB:performance.memory?Math.round(performance.memory.usedJSHeapSize/1048576):undefined}));}
        setPositions(data.xy,!data.initial);
      };
      worker.onerror=()=>onUnavailable?.();
      const copy=ends.slice();
      worker.postMessage({count,ends:copy,seed},seed?[copy.buffer,seed.buffer]:[copy.buffer]);
    }).catch(()=>onUnavailable?.());
  }
  return {
    fit,resize,select(i,locate=false){
      selected=Number.isInteger(i)?i:null;
      if(selected!==null&&locate){if(xy){cx=xy[i*2];cy=xy[i*2+1];zoom(Math.max(scale,1.1));}else pendingLocate=i;}
      schedule();
    },
    snapshot(){return {large:true,cx,cy,scale,fitted};},
    redraw:schedule,
    remove(i){hidden.add(i);if(xy){gl.bindBuffer(gl.ARRAY_BUFFER,points);gl.bufferSubData(gl.ARRAY_BUFFER,i*12+8,new Float32Array([-1]));rebuildGrid();nearDirty=farDirty=true;schedule();}},
    slider:value=>zoom(minScale*Math.exp(value/100*Math.log(maxScale/minScale))),
    change:factor=>zoom(scale*factor),
    toggle(){if(playing){playing=false;}else{if(cutoff===count){elapsed=0;cutoff=0;intervals.length=drawTimes.length=0;fit();}playing=true;last=performance.now();}
      events.play(playing,cutoff===count);schedule();},
    finish(){playing=false;cutoff=count;elapsed=Infinity;events.play(false,true);events.stats({count,links:edgeCount});schedule();},
    destroy(){
      if(disposed)return;disposed=true;worker?.terminate();observer.disconnect();unbind();
      doc.removeEventListener('visibilitychange',visibility);gpu.removeEventListener('webglcontextlost',lost);
      clearTimeout(motionTimer);if(frame!==null)globalThis.cancelAnimationFrame(frame);
      gl.deleteBuffer(points);for(const buffer of [...farBuffers,...nearBuffers])gl.deleteBuffer(buffer);gl.deleteProgram(np);gl.deleteProgram(ep);gpu.remove();ctx.clearRect(0,0,width,height);
    },
  };
}

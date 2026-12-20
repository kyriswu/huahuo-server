import { bindGestures } from './gestures.js';
import { playbackLabelAlpha, playbackTitles } from './layout.js';
import { loadLayout, saveLayout } from './layout-cache.js';
import { baseRadius, createRegionIndex, detailZoom, firstLevel, includeNeighbors, visibility } from './regions.js';

const {Worker,URL,setTimeout,clearTimeout,performance}=globalThis;
const clamp=(v,a,b)=>Math.min(b,Math.max(a,v));
const maxScale=3.2,edgeLimit=6000;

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
uniform float zoomDetail; uniform float playhead; uniform float interval;
float fade(float cell){return smoothstep(1.0,1.65,cell*zoomDetail);}
float growth(float id){return smoothstep(0.0,400.0,playhead-id*interval);}
vec4 project(vec2 p){return vec4((p-center)*scale*2.0/size*vec2(1.0,-1.0),0.0,1.0);}`;
const nodeVertex=`#version 300 es
layout(location=0) in vec2 position;layout(location=1) in float radius;layout(location=2) in float cell;
${cameraGL}
uniform float density;uniform float pinned;uniform float radiusScale;out float opacity;out float highlighted;
void main(){
 float id=float(gl_VertexID);
 gl_Position=id>=cutoff?vec4(3.0,3.0,0.0,1.0):project(position);
 highlighted=id==selected?1.0:0.0;
 float progress=growth(id);
 float visible=id==pinned?1.0:fade(cell)*progress;
 opacity=(selected<0.0||highlighted>0.0?1.0:0.48)*visible;
 gl_PointSize=density*2.0*(radius*radiusScale*mix(.45,1.0,progress)+highlighted*2.0);
}`;
const nodeFragment=`#version 300 es
precision highp float;in float opacity;in float highlighted;out vec4 color;
void main(){float d=length(gl_PointCoord-vec2(.5));if(d>.5)discard;color=vec4(vec3(mix(.70,.95,highlighted)),opacity*(1.0-smoothstep(.43,.5,d)));}`;
const edgeVertex=`#version 300 es
layout(location=0) in vec2 position;layout(location=1) in float distanceAlong;layout(location=2) in float rank;
layout(location=3) in vec2 endpoints;layout(location=4) in float cell;
${cameraGL}
out float along;flat out float shown;flat out float highlighted;
void main(){
 gl_Position=project(position);
 along=distanceAlong*scale;
 shown=rank<cutoff?fade(cell)*growth(rank):0.0;
 highlighted=(selected==endpoints.x||selected==endpoints.y)?1.0:0.0;
}`;
const edgeFragment=`#version 300 es
precision highp float;in float along;flat in float shown;flat in float highlighted;uniform float dashed;uniform float hasSelection;out vec4 color;
void main(){
 if(shown<=0.0||(dashed>.5&&mod(along,7.0)>4.0))discard;
 float alpha=hasSelection>.5&&highlighted<.5?.30:.80;
 color=vec4(vec3(mix(.46,.76,highlighted)),alpha*shown);
}`;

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
  const points=gl.createBuffer(),pointIndices=gl.createBuffer();
  const edgeBuffers=[gl.createBuffer(),gl.createBuffer()];
  const {ids,ends,priorities}=topology,count=ids.length,edgeCount=priorities.length;
  const degrees=new Uint32Array(count),growth=new Uint32Array(count+1);
  for(let e=0;e<edgeCount;e++){
    const a=ends[e*2],b=ends[e*2+1];degrees[a]++;degrees[b]++;growth[Math.max(a,b)+1]++;
  }
  for(let i=1;i<growth.length;i++)growth[i]+=growth[i-1];
  let xy,offsets,links,regions,levels,worker=null;
  const hidden=new Set();
  let width=0,height=0,density=1,cx=0,cy=0,scale=1,minScale=.001,fitted=true;
  let selected=null,hovered=null,frame=null,motionTimer=null,moving=false,disposed=false;
  let playing=false,elapsed=Infinity,last=0,cutoff=count;
  const span=9000,intervalMs=span/Math.max(1,count-1);
  let previewTitles=null,labelStarts=new Map();
  const started=performance.now();let firstPaint=true;const intervals=[],drawTimes=[];
  let renderedIds=[],renderedEdges=[],edgeCounts=[0,0],region=null;
  let pendingLocate=null,dragged=false,zoomDetail=0;
  const labelWidths=new Map();

  function schedule(){if(!disposed&&!doc.hidden&&xy&&width&&height&&frame===null)frame=globalThis.requestAnimationFrame(draw);}
  function uniforms(p){
    gl.useProgram(p);
    gl.uniform2f(gl.getUniformLocation(p,'center'),cx,cy);
    gl.uniform2f(gl.getUniformLocation(p,'size'),width,height);
    gl.uniform1f(gl.getUniformLocation(p,'scale'),scale);
    gl.uniform1f(gl.getUniformLocation(p,'zoomDetail'),zoomDetail);
    gl.uniform1f(gl.getUniformLocation(p,'playhead'),Math.min(span+400,elapsed));
    gl.uniform1f(gl.getUniformLocation(p,'interval'),intervalMs);
    gl.uniform1f(gl.getUniformLocation(p,'cutoff'),cutoff);
    gl.uniform1f(gl.getUniformLocation(p,'selected'),hovered??selected??-1);
  }
  function screen(i){return {x:width/2+(xy[i*2]-cx)*scale,y:height/2+(xy[i*2+1]-cy)*scale};}
  function radiusScale(){return .6+1.55*Math.sqrt(scale);}
  function nodeRadius(i){return baseRadius(degrees[i])*radiusScale();}
  function nodeOpacity(id){
    if(id===selected)return 1;
    const progress=clamp((elapsed-id*intervalMs)/400,0,1);
    return visibility(levels[id],zoomDetail)*progress*progress*(3-2*progress);
  }
  function getBounds(){
    if(!count)return {x:0,y:0,fit:1};
    let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity;
    for(let i=0;i<count;i++){const x=xy[i*2],y=xy[i*2+1];l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);}
    return {x:(l+r)/2,y:(t+b)/2,fit:clamp(Math.min((width-30)/Math.max(1,r-l),(height-30)/Math.max(1,b-t)),.0001,1.45)};
  }
  function scaleChanged(show=false){events.zoom(Math.log(scale/minScale)/Math.log(maxScale/minScale)*100,Math.round(scale*100),show);schedule();}
  function fit(){
    if(!xy)return;
    const b=getBounds();minScale=Math.max(.00005,b.fit/2);
    cx=b.x;cy=b.y;scale=b.fit;fitted=true;region=null;scaleChanged();
  }
  function setPositions(layout,final=false){
    if(disposed)return;
    const first=!xy;
    ({xy,levels,offsets,links}=layout);
    const packed=new Float32Array(count*4);
    for(let i=0;i<count;i++){
      packed[i*4]=xy[i*2];
      packed[i*4+1]=xy[i*2+1];
      packed[i*4+2]=baseRadius(degrees[i]);
      packed[i*4+3]=2**levels[i];
    }
    gl.bindBuffer(gl.ARRAY_BUFFER,points);gl.bufferData(gl.ARRAY_BUFFER,packed,gl.DYNAMIC_DRAW);
    regions=createRegionIndex(xy,levels);
    region=null;
    if(first||fitted){
      fit();
      if(first&&camera?.large){cx=camera.cx;cy=camera.cy;scale=clamp(camera.scale,minScale,maxScale);fitted=camera.fitted;scaleChanged();}
    }
    if(pendingLocate!==null){const i=pendingLocate;pendingLocate=null;cx=xy[i*2];cy=xy[i*2+1];zoom(Math.max(scale,1.1));}
    if(final&&topology.key)void saveLayout(topology.key,xy,levels);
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
    moving=true;clearTimeout(motionTimer);
    motionTimer=setTimeout(()=>{moving=false;schedule();},110);schedule();
  }
  function zoom(target,x=width/2,y=height/2){
    hovered=null;
    const next=clamp(target,minScale,maxScale);
    cx+=(x-width/2)*(1/scale-1/next);cy+=(y-height/2)*(1/scale-1/next);
    scale=next;fitted=false;motion();scaleChanged(true);
  }
  function updateRegion(){
    zoomDetail=detailZoom(count,width,height,scale);
    const level=firstLevel(zoomDetail);
    const halfWidth=(width/2+40)/scale,halfHeight=(height/2+40)/scale;
    if(region&&region.level===level&&cx-halfWidth>=region.left&&cx+halfWidth<=region.right&&
        cy-halfHeight>=region.top&&cy+halfHeight<=region.bottom)return;
    // Keep a small margin so most gesture frames change only GPU uniforms.
    region={
      level,left:cx-halfWidth*1.25,right:cx+halfWidth*1.25,
      top:cy-halfHeight*1.25,bottom:cy+halfHeight*1.25,
    };
    renderedIds=regions.query(region,level,hidden);
    if(selected!==null&&!hidden.has(selected)&&!renderedIds.includes(selected))renderedIds.unshift(selected);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,pointIndices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new Uint32Array(renderedIds),gl.DYNAMIC_DRAW);
    renderedEdges=offsets?regionEdges():[];
    edgeCounts=updateEdges(renderedEdges,edgeBuffers);
  }
  function regionEdges(){
    const visible=new Set(renderedIds),direct=new Set(),deep=new Set();
    // A hub is also reached through each visible neighbor, so never walk its
    // entire adjacency list during a gesture.
    for(const a of renderedIds){
      const stop=Math.min(offsets[a]+32,offsets[a+1]);
      for(let i=offsets[a];i<stop;i++){
        const e=links[i],b=ends[e*2]===a?ends[e*2+1]:ends[e*2];
        if(!visible.has(b))continue;
        if(priorities[e]!==1)direct.add(e);
        else if(deep.size<edgeLimit)deep.add(e);
        if(direct.size===edgeLimit)return [...direct];
      }
    }
    return [...direct,...deep].slice(0,edgeLimit);
  }
  function updateEdges(which,buffers){
    return [false,true].map((dashed,index)=>{
      const rows=which.filter(e=>(priorities[e]===1)===dashed);
      const vertices=new Float32Array(rows.length*14);
      for(let i=0;i<rows.length;i++){
        const e=rows[i],a=ends[e*2],b=ends[e*2+1],rank=Math.max(a,b),offset=i*14;
        const cell=2**Math.min(a===selected?Infinity:levels[a],b===selected?Infinity:levels[b]);
        const x=xy[a*2],y=xy[a*2+1],u=xy[b*2],v=xy[b*2+1];
        vertices.set([x,y,0,rank,a,b,cell,u,v,Math.hypot(u-x,v-y),rank,a,b,cell],offset);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER,buffers[index]);gl.bufferData(gl.ARRAY_BUFFER,vertices,gl.DYNAMIC_DRAW);
      return rows.length*2;
    });
  }
  function paintEdges(buffers,counts){
    for(const [index,buffer] of buffers.entries()){
      gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
      for(const [i,n,offset] of [[0,2,0],[1,1,8],[2,1,12],[3,2,16],[4,1,24]]){
        gl.enableVertexAttribArray(i);gl.vertexAttribPointer(i,n,gl.FLOAT,false,28,offset);
      }
      gl.uniform1f(gl.getUniformLocation(ep,'dashed'),index);
      gl.drawArrays(gl.LINES,0,counts[index]);
    }
  }
  function advancePlayback(dt){
    elapsed+=dt;
    cutoff=Math.min(count,Math.ceil(elapsed/intervalMs));
    events.stats({count:cutoff,links:growth[cutoff]});
    if(elapsed<span+400)return;
    playing=false;
    elapsed=Infinity;
    previewTitles=null;
    events.play(false,true);
    if(import.meta.env.DEV&&intervals.length){
      const p95=values=>values.sort((a,b)=>a-b)[Math.floor((values.length-1)*.95)];
      globalThis.console.info('Graph playback performance '+JSON.stringify({
        frames:intervals.length,
        meanIntervalMs:intervals.reduce((a,b)=>a+b,0)/intervals.length,
        p95IntervalMs:p95(intervals),p95DrawMs:drawTimes.length?p95(drawTimes):0,
      }));
    }
  }
  function preparePlaybackTitles(){
    const candidates=renderedIds.filter(id=>visibility(levels[id],zoomDetail)>=.5);
    previewTitles=playbackTitles(candidates,count,id=>degrees[id],width);
    const missing=[...previewTitles].map(id=>ids[id]).filter(id=>!metadata?.has(id));
    if(missing.length)onLabels?.(missing);
  }
  function draw(time){
    const drawStarted=performance.now();
    frame=null;if(disposed||!xy||!width||!height||doc.hidden)return;
    const interval=time-last,dt=Math.min(40,Math.max(0,interval));last=time;
    if(import.meta.env.DEV&&playing&&interval>0&&interval<250)intervals.push(interval);
    if(playing)advancePlayback(dt);
    updateRegion();
    if(playing&&!previewTitles)preparePlaybackTitles();
    gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
    uniforms(ep);gl.uniform1f(gl.getUniformLocation(ep,'hasSelection'),Number((hovered??selected)!==null));
    paintEdges(edgeBuffers,edgeCounts);
    uniforms(np);gl.uniform1f(gl.getUniformLocation(np,'density'),density);
    gl.uniform1f(gl.getUniformLocation(np,'radiusScale'),radiusScale());
    gl.uniform1f(gl.getUniformLocation(np,'pinned'),selected??-1);
    gl.bindBuffer(gl.ARRAY_BUFFER,points);
    gl.enableVertexAttribArray(0);gl.vertexAttribPointer(0,2,gl.FLOAT,false,16,0);
    gl.enableVertexAttribArray(1);gl.vertexAttribPointer(1,1,gl.FLOAT,false,16,8);
    gl.enableVertexAttribArray(2);gl.vertexAttribPointer(2,1,gl.FLOAT,false,16,12);
    gl.disableVertexAttribArray(3);gl.disableVertexAttribArray(4);
    gl.drawElements(gl.POINTS,renderedIds.length,gl.UNSIGNED_INT,0);
    ctx.clearRect(0,0,width,height);
    const highlighted=hovered??selected;
    let candidates=previewTitles?[...previewTitles]:[];
    const near=clamp((scale-.4)/.15,0,1);
    if(near>0)candidates=renderedIds;
    if(highlighted!==null)candidates=[highlighted,...candidates.filter(i=>i!==highlighted)];
    const boxes=[],missing=[],nextStarts=new Map();
    let fading=false;
    ctx.font='12px -apple-system, PingFang SC, sans-serif';ctx.textAlign='center';ctx.textBaseline='top';
    let inspected=0;
    for(const i of candidates){
      if(i>=cutoff||hidden.has(i)||nodeOpacity(i)<=0)continue;
      const p=screen(i),r=nodeRadius(i);
      if(p.x<0||p.x>width||p.y<0||p.y>height)continue;
      if(++inspected>(moving?32:120))break;
      if(i===highlighted){ctx.beginPath();ctx.arc(p.x,p.y,r+4,0,Math.PI*2);ctx.strokeStyle='#b3b3b3';ctx.stroke();}
      const title=metadata?.get(ids[i])?.title;
      if(!title){if(!moving&&!playing&&missing.length<60)missing.push(ids[i]);continue;}
      const label=Array.from(title).slice(0,15).join('');
      let w=labelWidths.get(label);if(w===undefined){w=ctx.measureText(label).width;labelWidths.set(label,w);if(labelWidths.size>600)labelWidths.delete(labelWidths.keys().next().value);}
      const x=clamp(p.x,w/2+4,width-w/2-4);
      const box={l:x-w/2-3,r:x+w/2+3,t:p.y+r+5,b:p.y+r+20};
      if(i!==highlighted&&boxes.some(b=>box.l<b.r&&box.r>b.l&&box.t<b.b&&box.b>b.t))continue;
      boxes.push(box);ctx.fillStyle=i===highlighted?'#fff':'#c4c4c4';ctx.lineWidth=3;ctx.strokeStyle='#1d1d1d';
      const preview=previewTitles?.has(i)?playbackLabelAlpha(elapsed,span,i*intervalMs):0;
      const start=labelStarts.get(i)??time;
      nextStarts.set(i,start);
      const reveal=clamp((time-start)/170,0,1);
      if(i!==highlighted&&near>0&&reveal<1)fading=true;
      ctx.globalAlpha=i===highlighted?1:nodeOpacity(i)*Math.max(preview,near*reveal);
      if(!moving||i===highlighted)ctx.strokeText(label,x,box.t);
      ctx.fillText(label,x,box.t);
      ctx.globalAlpha=1;
      if(boxes.length>=(moving?12:80))break;
    }
    labelStarts=nextStarts;
    if(missing.length)onLabels?.(missing);
    if(firstPaint){firstPaint=false;if(import.meta.env.DEV)globalThis.console.info('Graph first GPU frame '+JSON.stringify({count,edgeCount,ms:performance.now()-started}));}
    if(import.meta.env.DEV&&playing)drawTimes.push(performance.now()-drawStarted);
    if(playing||fading)schedule();
  }
  function hitNode(x,y){
    if(!xy)return null;
    let best=null,distance=Infinity;
    for(const i of renderedIds){
      if(i>=cutoff||hidden.has(i)||nodeOpacity(i)<.45)continue;
      const p=screen(i),d=Math.hypot(x-p.x,y-p.y);
      if(d<distance&&d<Math.max(8,nodeRadius(i)+4)){best={id:i};distance=d;}
    }
    return best;
  }
  function hitEdge(x,y){
    let best=null,distance=4;
    for(const e of renderedEdges){
      const a=ends[e*2],b=ends[e*2+1];
      if(a>=cutoff||b>=cutoff||hidden.has(a)||hidden.has(b)||Math.min(nodeOpacity(a),nodeOpacity(b))<.45)continue;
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
        const i=point.id;
        regions.move(i,dx/scale,dy/scale);
        gl.bindBuffer(gl.ARRAY_BUFFER,points);gl.bufferSubData(gl.ARRAY_BUFFER,i*16,xy.subarray(i*2,i*2+2));
        region=null;dragged=true;
      }
      else{cx-=dx/scale;cy-=dy/scale;}
      fitted=false;motion();
    },release(){hovered=null;if(dragged&&topology.layout){dragged=false;void saveLayout(topology.key,xy,levels);}schedule();},zoom,tap:events.tap});
  const observer=new globalThis.ResizeObserver(resize);observer.observe(canvas);resize();
  const onVisibilityChange=()=>{if(doc.hidden&&frame!==null){globalThis.cancelAnimationFrame(frame);frame=null;}else schedule();};
  doc.addEventListener('visibilitychange',onVisibilityChange);
  const lost=event=>{event.preventDefault();onUnavailable?.();};
  gpu.addEventListener('webglcontextlost',lost);
  events.stats({count,links:edgeCount});events.play(false,true);
  if(topology.layout){
    setPositions(topology.layout);
  }else{
    void loadLayout(topology.key,count).then(cached=>{
      const seed=cached?.xy??topology.seed;
      if(disposed)return;
      worker=new Worker(new URL('./layout-worker.js',import.meta.url),{type:'module'});
      worker.onmessage=({data})=>{
        if(disposed)return;
        data.links??=links;
        if(!cached)includeNeighbors(data,ends,priorities);
        if(!data.initial){topology.layout=data;worker.terminate();worker=null;if(import.meta.env.DEV)globalThis.console.info('Graph layout ready '+JSON.stringify({count,edgeCount,ms:performance.now()-started,heapMiB:performance.memory?Math.round(performance.memory.usedJSHeapSize/1048576):undefined}));}
        setPositions(data,!data.initial&&!cached);
      };
      worker.onerror=()=>onUnavailable?.();
      const copy=ends.slice();
      const transfer=[copy.buffer];
      if(seed)transfer.push(seed.buffer);
      if(cached)transfer.push(cached.levels.buffer);
      worker.postMessage({count,ends:copy,seed,cachedLevels:cached?.levels},transfer);
    }).catch(()=>onUnavailable?.());
  }
  return {
    fit,resize,select(i,locate=false){
      selected=Number.isInteger(i)?i:null;
      region=null;
      if(selected!==null&&locate){if(xy){cx=xy[i*2];cy=xy[i*2+1];zoom(Math.max(scale,1.1));}else pendingLocate=i;}
      schedule();
    },
    snapshot(){return {large:true,cx,cy,scale,fitted};},
    redraw:schedule,
    remove(i){hidden.add(i);region=null;schedule();},
    slider:value=>zoom(minScale*Math.exp(value/100*Math.log(maxScale/minScale))),
    change:factor=>zoom(scale*factor),
    toggle(){
      if(!playing&&elapsed===Infinity){
        elapsed=0;
        cutoff=0;
        intervals.length=drawTimes.length=0;
        fit();
      }
      playing=!playing;
      last=performance.now();
      events.play(playing,false);
      schedule();
    },
    finish(){playing=false;cutoff=count;elapsed=Infinity;previewTitles=null;events.play(false,true);events.stats({count,links:edgeCount});schedule();},
    destroy(){
      if(disposed)return;disposed=true;worker?.terminate();observer.disconnect();unbind();
      doc.removeEventListener('visibilitychange',onVisibilityChange);gpu.removeEventListener('webglcontextlost',lost);
      clearTimeout(motionTimer);if(frame!==null)globalThis.cancelAnimationFrame(frame);
      gl.deleteBuffer(points);gl.deleteBuffer(pointIndices);for(const buffer of edgeBuffers)gl.deleteBuffer(buffer);gl.deleteProgram(np);gl.deleteProgram(ep);gpu.remove();ctx.clearRect(0,0,width,height);
    },
  };
}

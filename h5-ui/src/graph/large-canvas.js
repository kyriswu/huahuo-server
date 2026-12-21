import { nodeEmphasis } from './node-emphasis.js';
import { bindGestures } from './gestures.js';
import { loadLayout, saveLayout } from './layout-cache.js';
import { baseRadius, createRegionIndex, detailZoom, firstLevel, includeNeighbors, regionEdges, visibility } from './regions.js';

const {Worker,URL,setTimeout,clearTimeout,performance}=globalThis;
const clamp=(v,a,b)=>Math.min(b,Math.max(a,v));
const maxScale=3.2;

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
const cameraGL=`uniform vec2 center; uniform vec2 size; uniform float scale; uniform float selected;
uniform float zoomDetail;
float fade(float cell){return smoothstep(1.0,1.65,cell*zoomDetail);}
vec4 project(vec2 p){return vec4((p-center)*scale*2.0/size*vec2(1.0,-1.0),0.0,1.0);}`;
const nodeVertex=`#version 300 es
layout(location=0) in vec2 position;layout(location=1) in float radius;layout(location=2) in float cell;
${cameraGL}
uniform float density;uniform float pinned;uniform float radiusScale;out float opacity;out float highlighted;
uniform vec3 emphasisRadii;
uniform float crowding;
out float isolated;out float tier;out float coreRadius;out float extent;
void main(){
 float id=float(gl_VertexID);
 gl_Position=project(position);
 highlighted=id==selected?1.0:0.0;
 float visible=id==pinned?1.0:fade(cell);
 opacity=(selected<0.0||highlighted>0.0?1.0:0.48)*visible;
 isolated=radius==emphasisRadii.x?1.0:0.0;
 tier=step(emphasisRadii.y,radius)+step(emphasisRadii.z,radius);
 float gain = tier > 1.5 ? 1.2 : 1.0;
 gain *= mix(1.0, .68, crowding);
 coreRadius=radius*radiusScale*gain+highlighted*2.0;
 float halo = tier > 1.5 ? mix(5.5, 2.4, crowding) : tier * 2.0;
 extent=coreRadius+min(30.0,coreRadius*halo)+.5/density;
 gl_PointSize=density*2.0*extent;
}`;
const nodeFragment=`#version 300 es
precision highp float;
uniform float crowding;
in float opacity;in float highlighted;in float isolated;in float tier;in float coreRadius;in float extent;
out vec4 color;
void main(){
 float distancePx=length(gl_PointCoord-vec2(.5))*2.0*extent;
 float edge=distancePx-coreRadius;
 float aa=max(fwidth(distancePx),.02);
 float core=1.0-smoothstep(-.5*aa,.5*aa,edge);
 vec3 neutral = mix(vec3(.90,.87,.85), vec3(.68,.68,.71), crowding);
 vec3 ink = mix(neutral, vec3(.59,.59,.62), isolated);
 float alpha=core;
 if(tier>.5){
   bool bright=tier>1.5;
   vec3 center=bright?vec3(1.0,.97,.91):vec3(1.0,.90,.74);
   vec3 rim=bright?vec3(1.0,.65,.08):vec3(1.0,.68,.43);
   ink=mix(center,rim,smoothstep(.42,.88,distancePx/coreRadius));
   float falloff=clamp(edge/(extent-coreRadius),0.0,1.0);
   float glow = (bright ? .56 : .22) * pow(1.0 - falloff, 4.0);
   float ring = 0.0;
   if (bright && highlighted < .5) {
     float offset = abs(edge - 3.0);
     ring = .55 * (1.0 - smoothstep(.275-.5*aa, .275+.5*aa, offset));
   }
   vec3 light=mix(vec3(1.0,.48,.15),vec3(1.0,.69,.36),ring);
   ink=mix(light,ink,core);
   alpha=max(core,glow+(1.0-glow)*ring);
 }
 if(alpha<=0.0)discard;
 color=vec4(mix(ink,vec3(1.0,.96,.87),highlighted*.4),alpha*opacity);
}`;
const edgeVertex=`#version 300 es
layout(location=0) in vec2 position;layout(location=1) in vec2 endpoints;layout(location=2) in float cell;
${cameraGL}
flat out float shown;flat out float highlighted;
void main(){
 gl_Position=project(position);
 shown=fade(cell);
 highlighted=(selected==endpoints.x||selected==endpoints.y)?1.0:0.0;
}`;
const edgeFragment=`#version 300 es
precision highp float;flat in float shown;flat in float highlighted;uniform float hasSelection;uniform float edgeOpacity;out vec4 color;
void main(){
 if(shown<=0.0)discard;
 float alpha = highlighted > .5 ? 1.0 : edgeOpacity * (hasSelection > .5 ? .4 : 1.0);
 color=vec4(mix(vec3(.67,.65,.64),vec3(1.0,.71,.47),highlighted),alpha*shown);
}`;

// Prepare the first frame while the local canvas is still accepting gestures.
export function prepareLayout(topology, ready, unavailable) {
  const {ids,ends,priorities}=topology;
  let cancelled=false,worker,links;
  void loadLayout(topology).then(cached=>{
    if(cancelled)return;
    worker=new Worker(new URL('./layout-worker.js',import.meta.url),{type:'module'});
    worker.onmessage=({data})=>{
      if(cancelled)return;
      data.links??=links;
      if(!cached?.levels)includeNeighbors(data,ends,priorities);
      if(data.initial)links=data.links;
      else{
        topology.layout=data;
        delete topology.seed;
        worker.terminate();
        worker=null;
        if(!cached?.levels)void saveLayout(topology,data.xy,data.levels);
      }
      ready(data);
    };
    worker.onerror=()=>{if(!cancelled)unavailable();};
    const copy=ends.slice(),weights=priorities.slice();
    const transfer=[copy.buffer,weights.buffer];
    if(cached)transfer.push(cached.xy.buffer);
    if(cached?.levels)transfer.push(cached.levels.buffer);
    worker.postMessage({count:ids.length,ends:copy,priorities:weights,seed:cached?.xy??topology.seed,cachedLevels:cached?.levels},transfer);
  }).catch(()=>{if(!cancelled)unavailable();});
  return ()=>{cancelled=true;worker?.terminate();};
}

export function createLargeCanvas(canvas,topology,events,{layout,camera,metadata,onLabels,onUnavailable}={}) {
  const doc=canvas.ownerDocument;
  const gpu=doc.createElement('canvas');
  gpu.style.pointerEvents='none';gpu.setAttribute('aria-hidden','true');
  canvas.before(gpu);
  const gl=gpu.getContext('webgl2',{alpha:true,antialias:true,preserveDrawingBuffer:false});
  const ctx=canvas.getContext('2d');
  if(!gl||!ctx){if(import.meta.env.DEV)globalThis.console.warn('Graph WebGL2 unavailable');gpu.remove();return null;}
  let np,ep;
  try{np=program(gl,nodeVertex,nodeFragment);ep=program(gl,edgeVertex,edgeFragment);}
  catch(error){if(import.meta.env.DEV)globalThis.console.warn(error);gpu.remove();return null;}
  const points=gl.createBuffer(),pointIndices=gl.createBuffer();
  const edgeBuffer=gl.createBuffer();
  const {ids,ends,priorities}=topology,count=ids.length,edgeCount=priorities.length;
  let xy,offsets,links,regions,levels;
  const emphasis=nodeEmphasis(count, edgeCount * 2);
  const degree=i=>offsets[i+1]-offsets[i];
  const hidden=new Set();
  let width=0,height=0,density=1,cx=0,cy=0,scale=1,minScale=.001,fitted=true;
  let selected=null,hovered=null,frame=null,motionTimer=null,moving=false,disposed=false;
  let labelStarts=new Map();
  const started=performance.now();let firstPaint=true;
  let renderedIds=[],renderedEdges=[],edgeVertexCount=0,region=null;
  let dragged=false,zoomDetail=0;
  const labelWidths=new Map();

  function schedule(){if(!disposed&&!doc.hidden&&xy&&width&&height&&frame===null)frame=globalThis.requestAnimationFrame(draw);}
  function uniforms(p){
    gl.useProgram(p);
    gl.uniform2f(gl.getUniformLocation(p,'center'),cx,cy);
    gl.uniform2f(gl.getUniformLocation(p,'size'),width,height);
    gl.uniform1f(gl.getUniformLocation(p,'scale'),scale);
    gl.uniform1f(gl.getUniformLocation(p,'zoomDetail'),zoomDetail);
    gl.uniform1f(gl.getUniformLocation(p,'selected'),hovered??selected??-1);
  }
  function screen(i){return {x:width/2+(xy[i*2]-cx)*scale,y:height/2+(xy[i*2+1]-cy)*scale};}
  function radiusScale(){return (.6+1.55*Math.sqrt(scale))*clamp(.3+scale*8,.56,1);}
  function nodeRadius(i){return baseRadius(degree(i))*radiusScale();}
  function nodeOpacity(id){
    if(id===selected)return 1;
    return visibility(levels[id],zoomDetail);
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
  function setPositions(layout){
    if(disposed)return;
    const first=!xy;
    // Keep a search result or selected node under the same screen location
    // when a cold preview is replaced by the final coordinates.
    if(!first&&!fitted&&selected!==null){
      cx+=layout.xy[selected*2]-xy[selected*2];
      cy+=layout.xy[selected*2+1]-xy[selected*2+1];
    }
    ({xy,levels,offsets,links}=layout);
    const packed=new Float32Array(count*4);
    for(let i=0;i<count;i++){
      packed[i*4]=xy[i*2];
      packed[i*4+1]=xy[i*2+1];
      packed[i*4+2]=baseRadius(degree(i));
      packed[i*4+3]=2**levels[i];
    }
    gl.bindBuffer(gl.ARRAY_BUFFER,points);gl.bufferData(gl.ARRAY_BUFFER,packed,gl.DYNAMIC_DRAW);
    regions=createRegionIndex(xy,levels);
    region=null;
    if(first||fitted){
      fit();
      if(first&&camera?.large){cx=camera.cx;cy=camera.cy;scale=clamp(camera.scale,minScale,maxScale);fitted=camera.fitted;scaleChanged();}
    }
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
    renderedEdges=regionEdges(renderedIds,topology,{offsets,links,levels,xy},level,width*height,selected);
    edgeVertexCount=updateEdges(renderedEdges);
  }
  function edgeLevel(e,a,b){
    if(a===selected)return levels[b];
    if(b===selected)return levels[a];
    return Math.min(levels[a],levels[b],priorities[e]===1?7:Infinity);
  }
  function updateEdges(edges) {
    const vertices = new Float32Array(edges.length * 10);
    for (const [index, edge] of edges.entries()) {
      const a = ends[edge * 2], b = ends[edge * 2 + 1];
      const cell = 2 ** edgeLevel(edge, a, b);
      vertices.set([xy[a*2], xy[a*2+1], a, b, cell, xy[b*2], xy[b*2+1], a, b, cell], index * 10);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, edgeBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
    return edges.length * 2;
  }
  function paintEdges() {
    gl.bindBuffer(gl.ARRAY_BUFFER, edgeBuffer);
    for (const [location, components, offset] of [[0,2,0], [1,2,8], [2,1,16]]) {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, components, gl.FLOAT, false, 20, offset);
    }
    gl.drawArrays(gl.LINES, 0, edgeVertexCount);
  }
  function draw(time){
    frame=null;if(disposed||!xy||!width||!height||doc.hidden)return;
    updateRegion();
    gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);gl.enable(gl.BLEND);gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
    uniforms(ep);gl.uniform1f(gl.getUniformLocation(ep,'hasSelection'),Number((hovered??selected)!==null));
    // WebGL 的线宽为一个设备像素，按屏幕密度补偿覆盖率。
    gl.uniform1f(gl.getUniformLocation(ep,'edgeOpacity'), Math.min(1, emphasis.edgeOpacity * density * .8));
    paintEdges();
    uniforms(np);gl.uniform1f(gl.getUniformLocation(np,'density'),density);
    gl.uniform3f(gl.getUniformLocation(np,'emphasisRadii'), baseRadius(0), baseRadius(emphasis.warm), baseRadius(emphasis.bright));
    gl.uniform1f(gl.getUniformLocation(np,'crowding'), emphasis.density);
    gl.uniform1f(gl.getUniformLocation(np,'radiusScale'),radiusScale());
    gl.uniform1f(gl.getUniformLocation(np,'pinned'),selected??-1);
    gl.bindBuffer(gl.ARRAY_BUFFER,points);
    gl.enableVertexAttribArray(0);gl.vertexAttribPointer(0,2,gl.FLOAT,false,16,0);
    gl.enableVertexAttribArray(1);gl.vertexAttribPointer(1,1,gl.FLOAT,false,16,8);
    gl.enableVertexAttribArray(2);gl.vertexAttribPointer(2,1,gl.FLOAT,false,16,12);
    gl.disableVertexAttribArray(3);
    gl.drawElements(gl.POINTS,renderedIds.length,gl.UNSIGNED_INT,0);
    ctx.clearRect(0,0,width,height);
    const highlighted=hovered??selected;
    const near=clamp((scale-.4)/.15,0,1);
    let candidates=near>0?renderedIds:[];
    if(highlighted!==null)candidates=[highlighted,...candidates.filter(i=>i!==highlighted)];
    const boxes=[],missing=[],nextStarts=new Map();
    const labelLimit=clamp(Math.round(width*height/12000),1,moving?12:80);
    let fading=false;
    ctx.font='12px -apple-system, PingFang SC, sans-serif';ctx.textAlign='center';ctx.textBaseline='top';
    let inspected=0;
    for(const i of candidates){
      if(hidden.has(i)||nodeOpacity(i)<=0)continue;
      const p=screen(i),r=nodeRadius(i);
      if(p.x<0||p.x>width||p.y<0||p.y>height)continue;
      if(++inspected>(moving?32:120))break;
      if(i===highlighted){ctx.beginPath();ctx.arc(p.x,p.y,r+4,0,Math.PI*2);ctx.strokeStyle='#ffdab5';ctx.stroke();}
      const title=metadata?.get(ids[i])?.title;
      if(!title){if(!moving&&missing.length<Math.min(60,labelLimit*2))missing.push(ids[i]);continue;}
      const label=Array.from(title).slice(0,15).join('');
      let w=labelWidths.get(label);if(w===undefined){w=ctx.measureText(label).width;labelWidths.set(label,w);if(labelWidths.size>600)labelWidths.delete(labelWidths.keys().next().value);}
      const x=clamp(p.x,w/2+4,width-w/2-4);
      const box={l:x-w/2-3,r:x+w/2+3,t:p.y+r+5,b:p.y+r+20};
      if(i!==highlighted&&(box.b>height||boxes.some(b=>box.l<b.r&&box.r>b.l&&box.t<b.b&&box.b>b.t)))continue;
      boxes.push(box);ctx.fillStyle=i===highlighted?'#fff':'#c4c4c4';ctx.lineWidth=3;ctx.strokeStyle='#17171a';
      const start=labelStarts.get(i)??time;
      nextStarts.set(i,start);
      const reveal=clamp((time-start)/170,0,1);
      if(i!==highlighted&&near>0&&reveal<1)fading=true;
      ctx.globalAlpha=i===highlighted?1:nodeOpacity(i)*near*reveal;
      if(!moving||i===highlighted)ctx.strokeText(label,x,box.t);
      ctx.fillText(label,x,box.t);
      ctx.globalAlpha=1;
      if(boxes.length>=labelLimit)break;
    }
    labelStarts=nextStarts;
    if(missing.length)onLabels?.(missing);
    if(firstPaint){firstPaint=false;if(import.meta.env.DEV)globalThis.console.info('Graph first GPU frame '+JSON.stringify({count,edgeCount,ms:performance.now()-started}));}
    if(fading)schedule();
  }
  function hitNode(x,y){
    if(!xy)return null;
    let best=null,distance=Infinity;
    for(const i of renderedIds){
      if(hidden.has(i)||nodeOpacity(i)<.45)continue;
      const p=screen(i),d=Math.hypot(x-p.x,y-p.y);
      if(d<distance&&d<Math.max(8,nodeRadius(i)+4)){best={id:i};distance=d;}
    }
    return best;
  }
  function hitEdge(x,y){
    let best=null,distance=4;
    for(const e of renderedEdges){
      const a=ends[e*2],b=ends[e*2+1];
      if(hidden.has(a)||hidden.has(b)||visibility(edgeLevel(e,a,b),zoomDetail)<.45)continue;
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
    },release(){hovered=null;if(dragged&&topology.layout){dragged=false;void saveLayout(topology,xy,levels);}schedule();},zoom,tap:events.tap});
  const observer=new globalThis.ResizeObserver(resize);observer.observe(canvas);resize();
  const onVisibilityChange=()=>{if(doc.hidden&&frame!==null){globalThis.cancelAnimationFrame(frame);frame=null;}else schedule();};
  doc.addEventListener('visibilitychange',onVisibilityChange);
  const lost=event=>{event.preventDefault();onUnavailable?.();};
  gpu.addEventListener('webglcontextlost',lost);
  events.stats({count,links:edgeCount});
  setPositions(layout);
  if(frame!==null){
    globalThis.cancelAnimationFrame(frame);
    draw(performance.now());
  }
  return {
    fit,resize,setPositions,select(i,locate=false){
      selected=Number.isInteger(i)?i:null;
      region=null;
      if(selected!==null&&locate){cx=xy[i*2];cy=xy[i*2+1];zoom(Math.max(scale,1.1));}
      schedule();
    },
    snapshot(){return {large:true,cx,cy,scale,fitted};},
    redraw:schedule,
    remove(i){hidden.add(i);region=null;schedule();},
    slider:value=>zoom(minScale*Math.exp(value/100*Math.log(maxScale/minScale))),
    change:factor=>zoom(scale*factor),
    destroy(){
      if(disposed)return;disposed=true;observer.disconnect();unbind();
      doc.removeEventListener('visibilitychange',onVisibilityChange);gpu.removeEventListener('webglcontextlost',lost);
      clearTimeout(motionTimer);if(frame!==null)globalThis.cancelAnimationFrame(frame);
      gl.deleteBuffer(points);gl.deleteBuffer(pointIndices);gl.deleteBuffer(edgeBuffer);gl.deleteProgram(np);gl.deleteProgram(ep);gpu.remove();ctx.clearRect(0,0,width,height);
    },
  };
}

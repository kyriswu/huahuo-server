import { nodeEmphasis, paintLight } from './node-emphasis.js';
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
uniform float density;
uniform float detailScale;
uniform float pinned;
uniform float radiusScale;
uniform vec4 emphasisRadii;
uniform float crowding;
out float opacity;
out float warmth;
out float coreRadius;
out float extent;
out float lightness;
void main(){
  float id = float(gl_VertexID);
  gl_Position = project(position);
  float visible = id == pinned ? 1.0 : fade(cell);
  // 比可点层更细的真实资产只画银色微点，随像素间距淡入，放大后平滑交接。
  float detail = smoothstep(3.0, 8.8, cell * detailScale) * (1.0 - smoothstep(.19, .4, scale));
  float front = sqrt(visible);
  float weight = smoothstep(1.8, 2.9, radius);
  // cell 表示该点所在的层级。密集区域的光晕随点间距平滑收敛。
  float room = smoothstep(1.5, 8.0, cell * zoomDetail);
  float hub = step(emphasisRadii.z, radius);
  float warm = step(emphasisRadii.y, radius);
  float isolated = step(radius, emphasisRadii.x);
  float packing = crowding * (1.0 - smoothstep(.16, .56, scale));
  warmth = mix(.52 * warm, 1.0, hub) * mix(1.0, room, packing) * front;
  lightness = .96 + .04 * smoothstep(1.0, 3.2, cell * zoomDetail) - .13 * isolated;
  opacity = mix((.51 + .49 * weight) * detail, 1.0, front) * (selected < 0.0 ? 1.0 : .24);
  float base = radius * radiusScale;
  float fine = min(base, 1.06 + .26 * room + .22 * warm);
  // 用这批资产实际的关联数范围拉开重点亮度。
  float importance = smoothstep(mix(emphasisRadii.z, emphasisRadii.w, .68), emphasisRadii.w, radius);
  coreRadius = mix(base * .78, fine, packing) + warmth * mix(.44, .40 + 1.32 * importance, packing);
  float fineRadius = (.66 + .48 * weight) * mix(.6, 1.0, detailScale / scale);
  coreRadius = mix(fineRadius, coreRadius, front);
  float reach = mix(3.1 * packing, min(22.0, 7.0 * coreRadius), warmth);
  extent = coreRadius + reach + .5 / density;
  gl_PointSize = density * 2.0 * extent;
}`;
const nodeFragment=`#version 300 es
precision highp float;
in float opacity;
in float warmth;
in float coreRadius;
in float extent;
in float lightness;
out vec4 color;
void main(){
  float d = length(gl_PointCoord - vec2(.5)) * 2.0 * extent;
  float edge = d - coreRadius;
  float aa = max(fwidth(d), .02) * 1.32;
  float core = 1.0 - smoothstep(-.5 * aa, .5 * aa, edge);
  vec3 silver = lightness * vec3(1.0, .975, .94);
  vec3 amber = mix(vec3(1.0,.97,.90), vec3(1.0,.66,.28), smoothstep(.48,.98,d/coreRadius));
  vec3 ink = mix(silver, amber, min(1.0, warmth * 1.45));
  float falloff = clamp(edge / (extent - coreRadius), 0.0, 1.0);
  float glow = mix(.09, .44, warmth) * pow(1.0 - falloff, 3.25);
  float alpha = core + glow * (1.0 - core);
  if (alpha <= 0.0) discard;
  color = vec4(mix(vec3(1.0,.61,.24), ink, core / alpha), alpha * opacity);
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
 float alpha = highlighted > .5 ? 1.0 : edgeOpacity * (hasSelection > .5 ? .28 : 1.0);
 color=vec4(mix(vec3(.67,.65,.64),vec3(1.0,.74,.45),highlighted),alpha*sqrt(shown));
}`;

// Prepare the first frame while the local canvas is still accepting gestures.
export function prepareLayout(topology, ready, unavailable) {
  const {ids,ends,priorities}=topology;
  let cancelled=false,worker,links;
  void loadLayout(topology).then(cached=>{
    if(cancelled)return;
    if (cached?.moves) topology.moves = cached.moves;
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
  let xy,sourceXY,offsets,links,regions,levels;
  const emphasis=nodeEmphasis(count, edgeCount * 2);
  const brightRadius = baseRadius(emphasis.bright);
  let peakRadius;
  const degree=i=>offsets[i+1]-offsets[i];
  const hidden=new Set();
  let width=0,height=0,density=1,cx=0,cy=0,scale=1,minScale=.001,fitted=true;
  let selected=null,hovered=null,frame=null,motionTimer=null,moving=false,disposed=false;
  let labelStarts=new Map();
  const started=performance.now();let firstPaint=true;
  let renderedIds=[],renderedEdges=[],pointCount=0,edgeVertexCount=0,region=null;
  let dragged=false,zoomDetail=0,detailScale=0,spacing=0;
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
    spacing = Math.sqrt(Math.PI * (r - l) * (b - t) / (4 * count));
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
    const display = layout.display ?? layout.xy;
    if (topology.moves) {
      for (const [id, point] of topology.moves) display.set(point, id * 2);
    }
    // Keep a search result or selected node under the same screen location
    // when a cold preview is replaced by the final coordinates.
    if(!first&&!fitted&&selected!==null){
      cx+=display[selected*2]-xy[selected*2];
      cy+=display[selected*2+1]-xy[selected*2+1];
    }
    ({xy:sourceXY,levels,offsets,links}=layout);
    xy = display;
    const packed=new Float32Array(count*4);
    peakRadius = brightRadius + .01;
    for(let i=0;i<count;i++){
      packed[i*4]=xy[i*2];
      packed[i*4+1]=xy[i*2+1];
      packed[i*4+2]=baseRadius(degree(i));
      peakRadius = Math.max(peakRadius, packed[i*4+2]);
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
    // 只收敛背景微点的密度。平均点距不足约 5px 时逐步减少细节。
    detailScale = scale * clamp(spacing * scale / 5.4, .4, 1);
    const detailLevel = scale < .4 ? firstLevel(detailScale / 3) : level;
    const halfWidth=(width/2+40)/scale,halfHeight=(height/2+40)/scale;
    if(region&&region.level===level&&region.detailLevel===detailLevel&&cx-halfWidth>=region.left&&cx+halfWidth<=region.right&&
        cy-halfHeight>=region.top&&cy+halfHeight<=region.bottom)return;
    // Keep a small margin so most gesture frames change only GPU uniforms.
    region={
      level,detailLevel,left:cx-halfWidth*1.25,right:cx+halfWidth*1.25,
      top:cy-halfHeight*1.25,bottom:cy+halfHeight*1.25,
    };
    renderedIds=regions.query(region,level,hidden);
    if(selected!==null&&!hidden.has(selected)&&!renderedIds.includes(selected))renderedIds.unshift(selected);
    // 背景点不参与命中、标签和选边。已固定的选中点只绘制一次。
    const background = regions.query(region, detailLevel, hidden, level - 1);
    if (selected !== null && levels[selected] < level) {
      const index = background.indexOf(selected);
      if (index !== -1) background.splice(index, 1);
    }
    pointCount = background.length + renderedIds.length;
    const indices = new Uint32Array(pointCount);
    indices.set(background);
    indices.set(renderedIds, background.length);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,pointIndices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,indices,gl.DYNAMIC_DRAW);
    renderedEdges=regionEdges(renderedIds,topology,{offsets,links,levels,xy:sourceXY},level,width*height,selected);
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
  function paintSelection(id) {
    // 只提亮本帧实际绘制的关联端点，和连线共用同一层级、渐隐值。
    for (const edge of renderedEdges) {
      const a = ends[edge * 2], b = ends[edge * 2 + 1];
      if (a !== id && b !== id) continue;
      const opacity = visibility(edgeLevel(edge, a, b), zoomDetail);
      if (!opacity) continue;
      const point = screen(a === id ? b : a);
      ctx.globalAlpha = Math.sqrt(opacity);
      paintLight(ctx, point.x, point.y, 2.3, 6, .36);
    }
    ctx.globalAlpha = 1;
    const center = screen(id);
    paintLight(ctx, center.x, center.y, clamp(nodeRadius(id), 3.8, 6), 18, .58);
  }

  function draw(time){
    frame=null;if(disposed||!xy||!width||!height||doc.hidden)return;
    updateRegion();
    gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);gl.enable(gl.BLEND);gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
    uniforms(ep);gl.uniform1f(gl.getUniformLocation(ep,'hasSelection'),Number((hovered??selected)!==null));
    // WebGL 的线宽为一个设备像素，按屏幕密度补偿覆盖率。
    gl.uniform1f(gl.getUniformLocation(ep,'edgeOpacity'), Math.min(1, emphasis.edgeOpacity * density * .92));
    paintEdges();
    uniforms(np);gl.uniform1f(gl.getUniformLocation(np,'density'),density);
    gl.uniform1f(gl.getUniformLocation(np,'detailScale'),detailScale);
    gl.uniform4f(gl.getUniformLocation(np,'emphasisRadii'), baseRadius(0), baseRadius(emphasis.warm), brightRadius, peakRadius);
    gl.uniform1f(gl.getUniformLocation(np,'crowding'), emphasis.density);
    gl.uniform1f(gl.getUniformLocation(np,'radiusScale'),radiusScale());
    gl.uniform1f(gl.getUniformLocation(np,'pinned'),selected??-1);
    gl.bindBuffer(gl.ARRAY_BUFFER,points);
    gl.enableVertexAttribArray(0);gl.vertexAttribPointer(0,2,gl.FLOAT,false,16,0);
    gl.enableVertexAttribArray(1);gl.vertexAttribPointer(1,1,gl.FLOAT,false,16,8);
    gl.enableVertexAttribArray(2);gl.vertexAttribPointer(2,1,gl.FLOAT,false,16,12);
    gl.disableVertexAttribArray(3);
    gl.drawElements(gl.POINTS,pointCount,gl.UNSIGNED_INT,0);
    ctx.clearRect(0,0,width,height);
    const highlighted=hovered??selected;
    if (highlighted !== null && !hidden.has(highlighted)) paintSelection(highlighted);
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
      if (i === selected && near === 0) continue;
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
        if (xy !== sourceXY || topology.moves) {
          topology.moves ??= new Map();
          topology.moves.set(i, [xy[i*2], xy[i*2+1]]);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER,points);gl.bufferSubData(gl.ARRAY_BUFFER,i*16,xy.subarray(i*2,i*2+2));
        region=null;dragged=true;
      }
      else{cx-=dx/scale;cy-=dy/scale;}
      fitted=false;motion();
    },release(){hovered=null;if(dragged&&topology.layout){dragged=false;void saveLayout(topology,sourceXY,levels);}schedule();},zoom,tap:events.tap});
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
    associationCount: id => hidden.size ? null : degree(id),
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

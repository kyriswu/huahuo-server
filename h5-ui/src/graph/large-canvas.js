import { nodeEmphasis } from './node-emphasis.js';
import { bindGestures } from './gestures.js';
import { loadLayout, saveLayout } from './layout-cache.js';
import { adjacency } from './layout-core.js';
import { compactGraph } from './topology.js';
import { detailLevels, detailZoom, firstLevel, includeNeighbors, regionEdges, visibility } from './regions.js';
import { arcPath, clamp, compose, fromTo, identity, lens, matrix, pathDistance,
  crowding, overviewOrientation, rotate, sphereLayout, sphereStyle, surface, turn } from './sphere.js';
import { createSky } from './sphere-gl.js';
import { createCanvasSky } from './sphere-canvas.js';
import { endpointWeight, focusGradient, localTitles, selectionGuide } from './sphere-detail.js';
import { entrance, flightProgress, flyTo, focusScale, maxFocusScale, returnFlight, enlarge, isSlowMotionFrame } from './sphere-motion.js';
import { createLights } from './sphere-lights.js';
import { chronologicalNodes } from './model.js';
import { browsePlan, nextBrowsePosition, paintBrowseCenter, paintBrowseLink, paintExploreLabels, revealPoints } from './sphere-explore.js';

const { URL, setTimeout, clearTimeout, performance } = globalThis;
const minScale = .6;
const home = turn(identity,-.16,-.28);

export function smallTopology(page, nodes) {
  const topology = compactGraph(page);
  const xy = Float32Array.from(nodes.flatMap(({x,y}) => [x,y]));
  const {offsets,links} = adjacency(topology.ids.length,topology.ends);
  topology.layout = {xy,offsets,links,levels:detailLevels(xy,offsets)};
  includeNeighbors(topology.layout,topology.ends,topology.priorities);
  return topology;
}

// 两次布局都有全量节点和邻接表。App 本次浏览固定第一套可用坐标，
// 包括从关联页返回。精排仍按原逻辑完成，缓存供下次打开使用。
export function prepareLayout(topology, ready, unavailable, {stable = false} = {}) {
  const { Worker } = globalThis;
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
        delete topology.seed;
        worker.terminate();
        worker=null;
        if(!cached?.levels)void saveLayout(topology,data.xy,data.levels);
      }
      if (stable && topology.layout) return;
      if (stable || !data.initial) topology.layout=data;
      ready(data);
    };
    worker.onerror=()=>{if(!cancelled && !topology.layout)unavailable();};
    const copy=ends.slice(),weights=priorities.slice();
    const transfer=[copy.buffer,weights.buffer];
    if(cached)transfer.push(cached.xy.buffer);
    if(cached?.levels)transfer.push(cached.levels.buffer);
    worker.postMessage({count:ids.length,ends:copy,priorities:weights,seed:cached?.xy??topology.seed,cachedLevels:cached?.levels},transfer);
  }).catch(()=>{if(!cancelled)unavailable();});
  return ()=>{cancelled=true;worker?.terminate();};
}

export function createLargeCanvas(canvas, topology, events, { layout, camera, metadata, intro, latest, onLabels, initiallySuspended = false } = {}) {
  const selectEdges = events.selectEdges !== false;
  const doc = canvas.ownerDocument;
  const gpu = doc.createElement('canvas');
  gpu.style.pointerEvents = 'none';
  gpu.setAttribute('aria-hidden','true');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  let sky,gl;
  try {
    gl = gpu.getContext('webgl2',{alpha:false,antialias:false});
    if (gl) sky = createSky(gl);
  } catch (error) {
    if (import.meta.env.DEV) globalThis.console.warn(error);
    gl = null;
  }
  if (gl) canvas.before(gpu);
  else sky = createCanvasSky(ctx);
  const stage = canvas.parentElement;
  stage.classList.add('sphere');
  const oldLabel = canvas.getAttribute('aria-label');
  canvas.setAttribute('aria-label','拖动旋转知识图谱，轻点亮点选择资产，轻点密集区域放大，双指缩放。可通过搜索查找资产。');
  const { ids, ends, priorities } = topology;
  const count = ids.length, edgeCount = priorities.length;
  const maxScale = 8 + 4 * clamp((count-3000)/7000,0,1);
  const style = sphereStyle(count);
  const lights = createLights(canvas,count,style.sparse,latest);
  const emphasis = nodeEmphasis(count,(topology.totalEdges ?? edgeCount)*2);
  const packed = new Float32Array(count*8);
  const hidden = new Set(), labelWidths = new Map();
  const started = performance.now();
  let selected = null, disposed = false, firstPaint = true;
  let width = 0, height = 0, centerY = 0, density = 1, base = 1, radius = 1;
  let restoredId = camera?.selectedId;
  let scale = camera?.large ? clamp(camera.scale,minScale,maxScale) : 1;
  let orientation = camera?.orientation ?? home;
  let panorama;
  let weight = 0, returnTo = camera?.returnTo ?? null;
  let touching = false, visible = true, suspended = initiallySuspended;
  let motionTimer, moving = false, frame = null, animation = null;
  let pixelRatioLimit = 2, lastMotionFrame = 0, slowFrames = 0;
  let frameRequestedAt = 0, lastDrawCost = 0;
  let economicalMotion = false, motionSky, simpleFrame = false;
  let data, stars, mapRadius, region, drawn = [], paths = [], tips = new Set();
  let labelStarts = new Map(), labelBoxes = [], labelIds = [], labelsDirty = true;
  let selectionBottom = 0;
  const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
  let focusEdges = [], focusNeighbors = new Set();
  let exploreMode = null, revealed = [], revealDirty = false, revealTimes = new Map();
  let browse = null, beforeBrowse = null, browseRequest = 0, browseOrder;
  const bounds = () => ({ width, base, centerY, radius, bottom:height-34 });

  function setExploreMode(mode, loading = false) {
    exploreMode = mode;
    revealed = [];
    revealTimes.clear();
    revealDirty = mode === 'reveal';
    browse = null;
    browseRequest++;
    events.exploration?.(mode,loading);
    labelBoxes = [];
    region = null;
    lights?.pause();
    schedule();
  }

  function clearExploration() {
    if (!exploreMode) return;
    beforeBrowse = null;
    setExploreMode(null);
  }

  function reveal() {
    interrupt();
    const next = exploreMode === 'reveal' ? null : 'reveal';
    weight = 0;
    beforeBrowse = null;
    setExploreMode(next);
  }

  function chronologicalOrder() {
    // 全景协议按时间升序。嵌入式组件的完整元数据可能使用其他顺序。
    if (!browseOrder) {
      if (metadata?.size===count && ids.every(id=>metadata.has(id))) {
        const indexes=new Map(ids.map((id,index)=>[id,index]));
        browseOrder=chronologicalNodes([...metadata.values()]).map(asset=>indexes.get(asset.assetId));
      } else browseOrder=ids.map((_,index)=>index);
    }
    return browseOrder;
  }

  function planBrowse(index, start) {
    return browsePlan(start,index,topology,data,stars,hidden,bounds());
  }

  function nextBrowse(restoreId, restorePose) {
    if (!count || disposed) return;
    const order=chronologicalOrder();
    const position=restoreId===undefined ? nextBrowsePosition(order,browse?.position??order.length,hidden) : order.indexOf(restoreId);
    if (position<0) { closeBrowse(); return; }
    interrupt();
    if (exploreMode !== 'browse') beforeBrowse = restorePose ?? {...pose(),weight:0};
    setExploreMode('browse');
    const center=order[position];
    const {flight,neighbors}=planBrowse(center,pose());
    browse={position,center,neighbors,clock:{duration:1050}};
    region=null;
    animate(flight);
    // 坐标和关联已在本地，镜头可以立即启动。仅按需合并读取当前和最多两份关联的标题。
    const request=browseRequest;
    const load=async()=>{
      if (disposed || request!==browseRequest) return;
      const loaded=await onLabels?.([center,...neighbors.map(item=>item.id)].map(id=>ids[id]));
      if (disposed || request!==browseRequest) return;
      if (loaded===false) events.exploreNotice?.('资产标题加载失败',load);
      else schedule();
    };
    void load();
  }

  function closeBrowse() {
    if (exploreMode !== 'browse') return;
    interrupt();
    const target = beforeBrowse;
    clearExploration();
    if (target) {
      const flight=returnFlight(pose(),target);
      flight.duration=600;
      animate(flight);
    } else weight=0;
  }
  function browsePoint(i) { return browse && (i===browse.center || browse.neighbors.some(item=>item.id===i)); }

  function updateFocusEdges() {
    focusEdges = [];
    focusNeighbors = new Set();
    if (selected === null || !data || !stars) return;
    const adjacent = [];
    const origin = stars[selected].normal;
    for (let i=data.offsets[selected]; i<data.offsets[selected+1]; i++) {
      const edge = data.links[i], a = ends[2*edge], b = ends[2*edge+1];
      const neighbor = a === selected ? b : a;
      if (hidden.has(neighbor)) continue;
      const n = stars[neighbor].normal;
      const rank = priorities[edge]*3 + n[0]*origin[0]+n[1]*origin[1]+n[2]*origin[2];
      adjacent.push({edge, neighbor, rank});
    }
    adjacent.sort((a,b) => b.rank-a.rank || a.edge-b.edge);
    for (const {edge,neighbor} of adjacent.slice(0,6)) {
      focusEdges.push(edge);
      focusNeighbors.add(neighbor);
    }
  }
  const nodeOpacity = i => i === selected || focusNeighbors.has(i) || browsePoint(i) ? 1 : visibility(data.levels[i],region.zoom);
  const nodeRadius = i => 2 + stars[i].degree/(stars[i].degree+6)*3 + scale*.4;

  function schedule() {
    if (!disposed && !suspended && visible && !doc.hidden && stars && width && height && frame === null) {
      frameRequestedAt = performance.now();
      frame = globalThis.requestAnimationFrame(draw);
    }
  }
  function motion() {
    lights?.pause();
    moving = true;
    clearTimeout(motionTimer);
    motionTimer = setTimeout(() => { moving = false; schedule(); },200);
    schedule();
  }
  function scaleChanged(show = false) {
    events.zoom(Math.log(scale/minScale)/Math.log(maxScale/minScale)*100,Math.round(scale*100),show);
    schedule();
  }
  function* neighbors(id, minimumLevel) {
    for (let i=data.offsets[id]; i<data.offsets[id+1]; i++) {
      const edge = data.links[i]*2;
      const other = ends[edge]===id ? ends[edge+1] : ends[edge];
      if (!hidden.has(other) && data.levels[other]>=minimumLevel) yield stars[other];
    }
  }
  const visibleNeighbors = id => neighbors(id,region.background);
  const zoomAt = r => detailZoom(count,width,2*centerY,1.25*r/mapRadius);
  const shade = () => Math.max(weight,animation?.fade ?? 0);
  const pose = () => ({orientation,scale,weight});
  function applyPose(next) {
    const changed = next.scale!==scale;
    ({orientation,scale,weight} = next);
    if (changed) scaleChanged();
  }
  function finishMotion() {
    if (animation?.closing) {
      selected = null;
      updateFocusEdges();
      region = null;
      weight = 0;
    } else if (animation?.landing) {
      events.landing(false);
      weight = 1;
    }
    animation = null;
  }
  function interrupt() {
    lights?.pause();
    if (!animation) return;
    finishMotion();
    schedule();
  }
  function animate(flight, flags) {
    lights?.pause();
    animation = {...flight, ...flags};
    if (reduced?.matches) {
      applyPose(flight.end);
      finishMotion();
    } else if (animation.landing) events.landing(true);
    schedule();
  }
  function advance(time) {
    if (!animation) return;
    const t = flightProgress(animation,time);
    const next = t===1 ? animation.end : animation.at(t);
    animation.fade = next.fade;
    applyPose(next);
    if (t===1) finishMotion();
    else schedule();
  }
  function fit() {
    clearExploration();
    returnTo = null;
    animate(returnFlight(pose(),panorama),{closing:true});
  }
  function focusFlight(origin, id, recenter) {
    // 连自动推近的上限都无法显示的远端，不应把镜头拉回更远处。
    const focusPoints = Array.from(focusNeighbors,neighbor => stars[neighbor]);
    const fitTarget = rotation => Math.min(maxFocusScale-1.15*style.sparse,
      focusScale(rotation,focusPoints,{width,base,center:centerY,bottom:selectionBottom}));
    return flyTo(origin,stars[id].normal,recenter ? () => origin.scale : fitTarget,recenter);
  }
  function retarget() {
    if (!animation?.landing) return;
    // 布局或安全区更新时只修正终点，沿用已经播放的进度，不重复入场和淡入。
    const {at,end} = focusFlight(animation.origin,selected,false);
    Object.assign(animation,{at,end});
  }
  function setPositions(nextLayout) {
    if (disposed) return;
    lights?.pause();
    data = nextLayout;
    const sphere = sphereLayout(topology,data,emphasis.bright);
    const previous = stars?.[selected];
    const oldHome = panorama?.orientation;
    stars = sphere.stars;
    updateFocusEdges();
    // 冷启动可能先有预布局。只在用户没有接管镜头时跟进最终坐标。
    const atHome = oldHome ? orientation === oldHome : !camera?.large;
    panorama = {orientation:overviewOrientation(stars[latest],home),scale:1,weight:0};
    if (oldHome && returnTo?.orientation === oldHome) returnTo = {...returnTo,orientation:panorama.orientation};
    if (oldHome && animation?.origin?.orientation === oldHome) animation.origin = panorama;
    if (animation?.entering) Object.assign(animation,entrance(panorama));
    else if (animation?.closing && animation.end.orientation === oldHome) {
      Object.assign(animation,returnFlight(animation.at(0),panorama));
    } else if (!animation && previous) {
      // 已经选中时，抵消这个点在两次布局间的位移，保留用户当前的旋转和倍率。
      orientation = compose(orientation,fromTo(stars[selected].normal,previous.normal));
    } else if (atHome && !animation && selected === null) orientation = panorama.orientation;
    sky.setSurface?.(stars);
    mapRadius = sphere.radius;
    region = null;
    retarget();
    scaleChanged();
  }
  function resize() {
    // 搜索框和软键盘遮挡画布时保留上一帧，避免键盘逐帧改变尺寸时重建 GPU 缓冲区。
    if (disposed || suspended) return;
    const box = canvas.getBoundingClientRect();
    const d = Math.min(pixelRatioLimit,globalThis.devicePixelRatio || 1);
    const center = stage.getBoundingClientRect().height/2;
    if (disposed || (width === box.width && height === box.height && density === d && centerY === center)) return;
    lights?.pause();
    centerY = center;
    width = box.width;
    height = box.height;
    if (selected !== null) selectionBottom = events.selectionTop();
    density = d;
    base = Math.max(1,Math.min(width*style.radiusRatio,centerY*.922));
    for (const layer of gl ? [canvas,gpu] : [canvas]) {
      layer.width = Math.round(width*d);
      layer.height = Math.round(height*d);
    }
    ctx.setTransform(d,0,0,d,0,0);
    gl?.viewport(0,0,gpu.width,gpu.height);
    region = null;
    retarget();
    schedule();
  }
  function pinch(before,after,target) {
    interrupt();
    const next = clamp(target,minScale,maxScale);
    function under(point, zoom) {
      return surface((point.x-width/2)/(base*zoom),(point.y-centerY)/(base*zoom));
    }
    orientation = compose(fromTo(under(before,scale),under(after,next)),orientation);
    scale = next;
    motion();
    scaleChanged(true);
  }
  function zoom(target, x, y) {
    // 滚轮和双指单独提供锚点。滑杆与加减键尽量把选中点留在屏幕原位。
    if (x === undefined && selected !== null && stars[selected].view &&
        !selectionGuide(stars[selected],width,selectionBottom,centerY)) {
      const normal = rotate(stars[selected].normal,matrix(orientation));
      const factor = base*scale*lens(normal[2]);
      const dx = normal[0]*factor, dy = normal[1]*factor;
      const shrink = Math.min(1,base*clamp(target,minScale,maxScale)*.98/Math.max(1,Math.hypot(dx,dy)));
      pinch({x:width/2+dx,y:centerY+dy},{x:width/2+dx*shrink,y:centerY+dy*shrink},target);
      return;
    }
    const anchor = { x:x ?? width/2, y:y ?? centerY };
    pinch(anchor,anchor,target);
  }

  // 旋转不改变层级与关联排序。高密度时只收敛最细的真实背景点。
  function updateRegion() {
    const zoom = zoomAt(radius);
    const level = firstLevel(zoom);
    const atRest = !moving && !animation;
    const background = count <= 6000 || atRest ? 4 : Math.min(level,firstLevel(radius/mapRadius/3.5));
    if (region && region.level === level && region.background === background) {
      region.zoom = zoom;
      return;
    }
    const visible = [], points = [];
    for (const star of stars) {
      const i = star.id;
      if (hidden.has(i)) continue;
      if (i === selected || data.levels[i] >= level) visible.push(i);
      if (i === selected || focusNeighbors.has(i) || browsePoint(i) || i === latest || data.levels[i] >= background) points.push(star);
    }
    visible.sort((a,b) => data.levels[b]-data.levels[a]);
    // 覆盖整个球面的关联预算，保留 regionEdges 原有的分层、优先级和选中上限。
    const area = Math.max(width*2*centerY,4*Math.PI*base*base);
    let edges = regionEdges(visible,topology,data,level,area*(count >= 1000 ? .32 : 1),selected,6);
    if (selected !== null) {
      edges = focusEdges.concat(edges.filter(e => ends[e*2] !== selected && ends[e*2+1] !== selected));
    }
    if (browse) edges = edges.filter(edge => !browse.neighbors.some(item=>item.edge===edge));
    region = { level, background, zoom, points, visible, edges };
  }

  function project() {
    const m = matrix(orientation);
    drawn.length = 0;
    for (const star of region.points) {
      const normal = rotate(star.normal,m,star.view);
      const z = normal[2], factor = lens(z)*star.shell;
      star.view = normal;
      star.px = normal[0]*factor;
      star.py = normal[1]*factor;
      star.x = width/2+radius*star.px;
      star.y = centerY+radius*star.py;
      if (star.x < -5 || star.x > width+5 || star.y < -5 || star.y > height+5) continue;
      drawn.push(star);
    }
  }
  function prepareEdges() {
    tips.clear();
    paths.length = 0;
    for (const edge of region.edges) {
      const a = ends[edge*2], b = ends[edge*2+1];
      const left = stars[a], right = stars[b];
      const depth = Math.min(left.view[2],right.view[2]);
      if (depth <= 0) continue;
      const focus = a === selected || b === selected;
      const alpha = Math.sqrt(Math.min(nodeOpacity(a),nodeOpacity(b)));
      if (!alpha) continue;
      // 由端点方向决定弯曲方向。方位接近的两条边走向一致，避免在起点绕成交叉。
      const phi = Math.atan2(right.py-left.py,right.px-left.px);
      const bend = focus ? -.12*Math.cos(phi-.24) : 0;
      const path = arcPath(left.view,right.view,radius,bend,left.shell,right.shell);
      paths.push({ a,b,edge,path,focus,alpha,depth });
      if (focus) tips.add(a === selected ? b : a);
    }
    if (!tips.size) return;
    let anchors = 0;
    for (const i of tips) anchors += endpointWeight(stars[i],width,selectionBottom);
    const tailPower = (1-.65*Math.min(1,anchors))/Math.sqrt(1+.19*Math.max(0,tips.size-anchors-2));
    for (const line of paths) {
      if (!line.focus) continue;
      const forward = line.a === selected;
      const tip = stars[forward ? line.b : line.a];
      const weight = endpointWeight(tip,width,selectionBottom);
      line.gradient = focusGradient(ctx,line.path,forward,tip.grain,weight,tailPower);
    }
  }
  function paintStars(renderer = sky, economical = false) {
    let j = 0;
    const stride = economical ? Math.max(1,Math.ceil(drawn.length/2400)) : 1;
    // 每个可见资产只上传一次，-1 时间轴起点、0 普通、1 强光、2 关联端点、3 选中。
    for (const s of drawn) {
      const kind = weight && s.id === selected ? 3 : weight && tips.has(s.id) ? 2 :
        s.hub ? 1 : s.id === latest ? -1 : 0;
      if (economical && !browsePoint(s.id) && kind === 0 && s.id % (s.view[2]<0 && drawn.length>1200 ? stride*2 : stride)) continue;
      packed[j++] = s.px;
      packed[j++] = s.py;
      packed[j++] = s.view[2];
      packed[j++] = s.grain;
      packed[j++] = s.degree/(s.degree+5);
      packed[j++] = nodeOpacity(s.id);
      packed[j++] = kind;
      packed[j++] = s.exposure;
    }
    renderer.draw(packed,j/8,{ width,height,centerY,radius,zoom:scale,density,focus:shade(),
      count,style,dense:region.dense,rotation:matrix(orientation) });
  }
  function paintEdges() {
    ctx.save();
    ctx.translate(width/2,centerY);
    ctx.lineJoin = 'round';
    const dim = shade();
    const background = (1-dim)*(1-.35*clamp((scale-1)/3,0,1)) + dim*.43*(1-.79*clamp((scale-1)/2,0,1));
    for (const { path, focus, alpha, depth, a, b, gradient } of paths) {
      if (focus) {
        ctx.strokeStyle = gradient;
        ctx.lineWidth = Math.max(.62,.78/density);
        // 与已点亮的端点同步，临近层级分界时仍能沿实线找到另一端。
        ctx.globalAlpha = .805*weight*Math.max(.65,alpha)*clamp(depth/.075,0,1);
      } else {
        const p = stars[a], q = stars[b];
        const sunlight = Math.max(0, -.32*(p.px+q.px)-.385*(p.py+q.py));
        const distance = Math.hypot(p.px-q.px,p.py-q.py);
        const exposure = .11+.26*p.exposure*q.exposure+.42*sunlight**3+.18*Number(p.hub || q.hub)
          + .44*style.sparse;
        ctx.lineWidth = (.42+.25*style.sparse)*(1-.15*region.dense);
        ctx.strokeStyle = '#ffe2c6';
        ctx.globalAlpha = Math.min(1,alpha*background*exposure*(.74+.26*depth)/(1+distance*1.15))*(1-.42*region.dense);
      }
      ctx.beginPath();
      ctx.moveTo(path[0],path[1]);
      for (let i = 2; i < path.length; i += 2) ctx.lineTo(path[i],path[i+1]);
      if (focus) {
        ctx.save();
        ctx.lineWidth += .84;
        ctx.globalAlpha *= .124;
        ctx.stroke();
        ctx.restore();
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  function paintLabels(time) {
    // 自动定位停在 2.64 倍以内，继续手动放大时才展开关联标题。
    const threshold = selected === null ? 2.55 : maxFocusScale;
    const near = clamp((scale-threshold)/(3.2-threshold),0,1);
    labelBoxes = [];
    if (!near) {
      labelStarts.clear();
      labelIds = [];
      return;
    }
    const bottom = selected === null ? height-34 : selectionBottom-5;
    // 移动时沿用上次的资产 ID，文字随球面投影移动。停稳后再补位和读取标题。
    if (labelsDirty && !moving && !animation) {
      labelIds = localTitles(drawn,width,bottom,labelIds,nodeOpacity,selected === null ? null : tips);
      labelsDirty = false;
    }
    const missing = [], nextStarts = new Map();
    let fading = false;
    ctx.font = '12px -apple-system, PingFang SC, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#0d0e1499';
    for (const i of labelIds) {
      const p = stars[i];
      if (hidden.has(i) || (selected !== null && !tips.has(i))) continue;
      if (p.view[2] <= 0 || p.x < 0 || p.x > width || p.y < 10 || p.y > bottom || nodeOpacity(i) <= 0) continue;
      const title = metadata?.get(ids[i])?.title;
      if (!title) {
        if (!moving && !animation) missing.push(ids[i]);
        continue;
      }
      const chars = Array.from(title);
      const label = chars.length <= 12 ? title : chars.slice(0,11).join('')+'…';
      let w = labelWidths.get(label);
      if (w === undefined) {
        w = ctx.measureText(label).width;
        labelWidths.set(label,w);
        if (labelWidths.size > 600) labelWidths.delete(labelWidths.keys().next().value);
      }
      const x = clamp(p.x,w/2+8,width-w/2-8);
      const y = p.y+(selected === null ? 9 : nodeRadius(i)+5);
      const box = { id:i, l:x-w/2-4, r:x+w/2+4, t:y-2, b:y+16 };
      if (box.b > bottom || labelBoxes.some(b => box.l<b.r && box.r>b.l && box.t<b.b && box.b>b.t)) continue;
      if (drawn.some(s => s.id !== i && (s.hub || tips.has(s.id) || s.id === selected || labelIds.includes(s.id)) &&
        s.view[2] > .1 && s.x > box.l-5 && s.x < box.r+5 && s.y > box.t-5 && s.y < box.b+5)) continue;

      const start = labelStarts.get(i) ?? time;
      nextStarts.set(i,start);
      const reveal = reduced?.matches ? 1 : clamp((time-start)/170,0,1);
      if (reveal < 1) fading = true;
      ctx.globalAlpha = nodeOpacity(i)*near*reveal;
      if (ctx.globalAlpha > .25) labelBoxes.push(box);
      if (selected === null && !p.hub) {
        ctx.save();
        ctx.fillStyle = '#ffe7d0';
        ctx.shadowColor = '#f5ba8299';
        ctx.shadowBlur = 4*density;
        ctx.beginPath();
        ctx.arc(p.x,p.y,2.6+.36*p.grain,0,Math.PI*2);
        ctx.fill();
        ctx.restore();
      }
      ctx.fillStyle = selected === null ? '#dbd7d2' : '#f3dfc8';
      ctx.strokeText(label,x,y);
      ctx.fillText(label,x,y);
      ctx.globalAlpha = 1;
    }
    labelStarts = nextStarts;
    if (missing.length) onLabels?.(missing);
    if (fading) schedule();
  }
  function paintExploration(time, changed) {
    labelBoxes = [];
    if (exploreMode === 'reveal') {
      revealDirty ||= changed;
      if (moving || touching || animation) return;
      if (revealDirty) {
        revealDirty = false;
        revealed = revealPoints(drawn,bounds(),nodeOpacity);
        revealTimes = new Map(revealed.filter(id => revealTimes.has(id)).map(id=>[id,revealTimes.get(id)]));
        void onLabels?.(revealed.map(id=>ids[id]));
      }
      const entries = [];
      for (const id of revealed) {
        if (hidden.has(id)) continue;
        const asset=metadata?.get(ids[id]);
        if (!asset) continue;
        const start=revealTimes.get(id) ?? time;
        revealTimes.set(id,start);
        const alpha=reduced?.matches ? 1 : clamp((time-start)/360,0,1);
        entries.push({p:stars[id],asset,alpha});
        if (alpha<1) schedule();
      }
      labelBoxes=paintExploreLabels(ctx,entries,bounds());
      return;
    }
    if (!browse || animation) return;
    const a=stars[browse.center], t=browse.finished || reduced?.matches ? 1 : flightProgress(browse.clock,time);
    browse.finished=t===1;
    const area={...bounds(),browse:true};
    const center={p:a,asset:metadata?.get(ids[a.id]),alpha:1,primary:true};
    const entries=browse.neighbors.map(item=>({p:stars[item.id],asset:metadata?.get(ids[item.id]),alpha:1}));
    const readable=paintExploreLabels(ctx,[center,...entries],area,false);
    paintBrowseCenter(ctx,a,t);
    center.alpha=clamp(t/.18,0,1);
    const labels=[center];
    for (const [i,entry] of entries.entries()) {
      // 第二条的标题必须能放下，再点亮对应的端点和实线。
      if (i>0 && ![center,...entries].every(item=>readable.some(box=>box.id===item.p.id))) continue;
      const progress=i===0?t:clamp((t-.25)/.75,0,1);
      entry.alpha=paintBrowseLink(ctx,a,entry.p,area,progress,i===0?1:.68);
      labels.push(entry);
    }
    labelBoxes=paintExploreLabels(ctx,labels,area);
    if (t<1) schedule();
    else if (!browse.prefetched && !moving && !touching) {
      browse.prefetched=true;
      const order=chronologicalOrder();
      const next=nextBrowsePosition(order,browse.position,hidden);
      if (next>=0 && next!==browse.position) {
        const index=order[next], plan=planBrowse(index,pose());
        void onLabels?.([index,...plan.neighbors.map(item=>item.id)].map(id=>ids[id]));
      }
    }
  }

  let awayFromHome = false;
  function updateHomeControl() {
    if (animation?.entering) return;
    const angle = Math.abs(orientation.reduce((sum,v,i)=>sum+v*panorama.orientation[i],0));
    const away = Math.abs(scale-1)>.015 || angle<.9998;
    if (away!==awayFromHome) {
      awayFromHome=away;
      events.homeChanged?.(away);
    }
  }
  function draw(time) {
    frame = null;
    if (disposed || suspended || !stars || !width || !height || doc.hidden) return;
    const startedDraw = performance.now();
    // 手指事件较稀疏时，帧间隔本身不能代表渲染性能。结合等待与上一帧绘制耗时判断。
    // 优先降低内部像素数，只有最低分辨率仍持续吃力时才使用简化运动绘制。
    if (moving || animation) {
      const interval = time - lastMotionFrame;
      const workload = startedDraw-frameRequestedAt+lastDrawCost;
      slowFrames = lastMotionFrame && isSlowMotionFrame(interval,workload,density) ? slowFrames + 1 : 0;
      lastMotionFrame = time;
      if (slowFrames >= (density > 1 ? 5 : 7) && !economicalMotion) {
        slowFrames = 0;
        if (density > 1) {
          pixelRatioLimit = density > 1.3 ? 1.25 : 1;
          resize();
        } else economicalMotion = true;
      }
    } else {
      lastMotionFrame = slowFrames = 0;
    }
    advance(time);
    radius = base*scale;
    updateRegion();
    // 仅标题渐显或元数据补齐时不重复投影和绘制三维纹理。
    const changed = region.orientation !== orientation || region.radius !== radius || region.weight !== weight;
    if (changed) {
      region.dense = crowding(count,scale);
      project();
      prepareEdges();
      labelsDirty = true;
      if (selected !== null && !animation?.landing && !animation?.closing) {
        events.indicate(selectionGuide(stars[selected],width,selectionBottom,centerY));
      }
      region.orientation = orientation;
      region.radius = radius;
      region.weight = weight;
      updateHomeControl();
    }
    ctx.clearRect(0,0,width,height);
    const simple = economicalMotion && Boolean(moving || animation);
    if (simple !== simpleFrame) gpu.style.visibility = simple ? 'hidden' : '';
    if (simple) {
      motionSky ??= createCanvasSky(ctx,{ motion:true });
      paintStars(motionSky,true);
    } else if (changed || !gl || simpleFrame) {
      paintStars();
    }
    simpleFrame = simple;
    paintEdges();
    if (exploreMode) paintExploration(time,changed);
    else paintLabels(time);
    if (!exploreMode && visible && !animation && !moving && !touching && !reduced?.matches) {
      if (selected === null && scale<=1.7) {
        lights?.resume(drawn,visibleNeighbors,width,height,density);
      } else if (selected !== null && !selectionGuide(stars[selected],width,selectionBottom,centerY)) {
        lights?.resume(drawn,visibleNeighbors,width,height,density,stars[selected]);
      }
    }
    if (firstPaint) {
      firstPaint = false;
      if (import.meta.env.DEV) globalThis.console.info('Graph first GPU frame '+JSON.stringify({ count,edgeCount,ms:performance.now()-started }));
    }
    lastDrawCost = performance.now()-startedDraw;
  }
  function hitEdge(x,y) {
    let best = null, distance = 4;
    for (const { a,b,edge,path,alpha } of paths) {
      if (hidden.has(a) || hidden.has(b) || alpha*alpha < .45) continue;
      const d = pathDistance(path,x-width/2,y-centerY);
      if (d >= distance) continue;
      distance = d;
      best = { a,b,displayPriority:priorities[edge],evidence:topology.evidence?.get(Math.min(a,b)*count+Math.max(a,b)) };
    }
    return best;
  }
  function hitNode(x,y) {
    const label = labelBoxes.find(box => x >= box.l && x <= box.r && y >= box.t && y <= box.b);
    if (label && !hidden.has(label.id)) return { id:label.id };
    let best, bright, distance = Infinity, next = Infinity, lightDistance = 12;
    for (const s of drawn) {
      if (s.view[2] <= 0 || hidden.has(s.id)) continue;
      const d = Math.hypot(x-s.x,y-s.y);
      const recent = s.id === latest && s.view[2] > .48 && selected === null;
      if (d < lightDistance && (recent || s.id === selected || browsePoint(s.id) || revealed.includes(s.id) || tips.has(s.id) || labelBoxes.some(box => box.id === s.id) || (s.hub && s.view[2] > .32))) {
        bright = s;
        lightDistance = d;
      }
      if (d < distance) {
        next = distance;
        best = s;
        distance = d;
      } else if (d < next) next = d;
    }
    if (bright && (scale < 1.7 || lightDistance < distance+4)) return { id:bright.id };
    if (!best || distance > 8 || (selectEdges && distance > 3 && hitEdge(x,y))) return null;
    const crowded = next < 10 || next-distance < 4 || best.view[2] < .24;
    return { id:best.id, enlarge:crowded && scale < maxScale-.01 };
  }
  const unbind = bindGestures(canvas,{
    get scale() { return scale; },
    dragThreshold:type => type === 'mouse' ? 4 : 8,
    hitNode, hitEdge, selectEdges, zoom, pinch,
    press() {
      touching = true;
      interrupt();
      if (browse) browse.finished=true;
    },
    idle() { touching = false; schedule(); },
    move(_,dx,dy) {
      orientation = turn(orientation,dx/radius,dy/radius);
      motion();
    },
    tap(point,edge) {
      if (point?.id === selected) return;
      if (point?.enlarge) {
        animate(enlarge(pose(),stars[point.id].normal,scale < 1.9 ? 3.5 : Math.min(maxScale,scale*2.35)));
      } else if (point || edge) {
        events.tap(point,edge);
      }
    },
  });
  const observer = new globalThis.ResizeObserver(resize);
  observer.observe(canvas);
  observer.observe(stage);
  resize();
  const onVisibilityChange = () => {
    if (doc.hidden || !visible) {
      lights?.pause();
      if (frame !== null) globalThis.cancelAnimationFrame(frame);
      frame = null;
    } else {
      region = null;
      schedule();
    }
  };
  const intersection = globalThis.IntersectionObserver && new globalThis.IntersectionObserver(([entry]) => {
    if (visible===entry.isIntersecting) return;
    visible = entry.isIntersecting;
    onVisibilityChange();
  });
  intersection?.observe(stage);
  function onMotionPreference() {
    if (reduced.matches) {
      lights?.pause();
      if (animation) {
        applyPose(animation.end);
        finishMotion();
      }
    }
    schedule();
  }
  reduced?.addEventListener?.('change',onMotionPreference);
  doc.addEventListener('visibilitychange',onVisibilityChange);
  function lost() {
    // 换用同一前景画布继续绘制，保留用户正在看的资产、镜头和数据。
    gpu.remove();
    gl = null;
    sky = createCanvasSky(ctx);
    region = null;
    resize();
    schedule();
  }
  if (gl) gpu.addEventListener('webglcontextlost',lost,{once:true});
  events.stats({count,links:topology.totalEdges ?? edgeCount});
  events.browseAvailable?.(count>0);
  setPositions(layout);
  if (intro && !reduced?.matches) animate(entrance(panorama),{entering:true});
  if (frame !== null) {
    globalThis.cancelAnimationFrame(frame);
    draw(performance.now());
  }
  function setSuspended(value) {
    if (disposed || suspended === value) return;
    suspended = value;
    if (suspended) {
      if (browse) browse.clock.lastFrame=null;
      lights?.pause();
      if (frame !== null) globalThis.cancelAnimationFrame(frame);
      frame = null;
    } else {
      resize();
      schedule();
    }
  }
  return {
    associationCount: id => hidden.size ? null : stars[id].degree,
    fit, resize, setPositions, setSuspended, reveal, nextBrowse, closeBrowse,
    select(i,force=false) {
      if (exploreMode) {
        interrupt();
        clearExploration();
        // 关闭探索后维持手上的视角。新选点沿用现有聚焦过渡。
        if (!Number.isInteger(i)) weight=0;
      }
      const recenter = force && i===selected && !animation?.closing && !animation?.landing;
      if (i !== selected) {
        labelIds = [];
        labelStarts.clear();
        labelBoxes = [];
      }
      if (!Number.isInteger(i)) {
        if (selected!==null) {
          animate(returnFlight(pose(),returnTo ?? panorama),{closing:true});
          returnTo = null;
        }
        return;
      }
      selected = i;
      updateFocusEdges();
      selectionBottom = events.selectionTop();
      region = null;
      if (!force && restoredId === ids[selected]) {
        animation = null;
        weight = 1;
      } else {
        returnTo ??= {...pose(),weight:0};
        const origin = pose();
        animate(focusFlight(origin,selected,recenter),{landing:!recenter,origin});
      }
      restoredId = null;
      schedule();
    },
    snapshot() {
      const target = animation?.end ?? pose();
      return { large:true, selectedId:animation?.closing ? undefined : ids[selected],
        browseId:browse ? ids[browse.center] : undefined, beforeBrowse,
        orientation:target.orientation, scale:target.scale, returnTo };
    },
    redraw:schedule,
    remove(i) {
      hidden.add(i);
      if (browse?.center===i) nextBrowse();
      else if (browse) browse.neighbors=browse.neighbors.filter(item=>item.id!==i);
      updateFocusEdges();
      lights?.pause();
      region = null;
      schedule();
    },
    slider:value => zoom(minScale*Math.exp(value/100*Math.log(maxScale/minScale))),
    change:factor => zoom(scale*factor),
    destroy() {
      if (disposed) return;
      disposed = true;
      browseRequest++;
      observer.disconnect();
      intersection?.disconnect();
      reduced?.removeEventListener?.('change',onMotionPreference);
      lights?.destroy();
      unbind();
      doc.removeEventListener('visibilitychange',onVisibilityChange);
      gpu.removeEventListener('webglcontextlost',lost);
      clearTimeout(motionTimer);
      if (frame !== null) globalThis.cancelAnimationFrame(frame);
      sky.destroy?.();
      gpu.remove();
      stage.classList.remove('sphere');
      ctx.clearRect(0,0,width,height);
      canvas.setAttribute('aria-label',oldLabel);
    },
  };
}

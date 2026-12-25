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
import { overviewArcs, endpointWeight, focusGradient, localTitles, selectionGuide } from './sphere-detail.js';
import { entrance, flightProgress, flyTo, focusScale, maxFocusScale, returnFlight, enlarge, isSlowMotionFrame } from './sphere-motion.js';
import { createLights } from './sphere-lights.js';
import { chronologicalNodes } from './model.js';
import { browsePlan, nextBrowsePosition, paintBrowseCenter, paintBrowseLink, paintExploreLabels } from './sphere-explore.js';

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

export function createLargeCanvas(canvas, topology, events, { layout, camera, metadata, intro, latest, onLabels, titlesVisible = true, additions, initiallySuspended = false } = {}) {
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
  // 只有少量真实关联时，保留每一条，避免全景筛选把它们全部滤掉。
  const sparseLinks = edgeCount <= 7 && edgeCount === (topology.totalEdges ?? edgeCount);
  const maxScale = 8 + 4 * clamp((count-3000)/7000,0,1);
  const style = sphereStyle(count);
  const lights = createLights(canvas,count,style.sparse,latest);
  const emphasis = nodeEmphasis(count,(topology.totalEdges ?? edgeCount)*2);
  const packed = new Float32Array(count*8);
  const hidden = new Set();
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
  let exploreMode = null, firstTitles = intro, labelTimer;
  let browse = null, beforeBrowse = null, browseRequest = 0, browseOrder;
  const bounds = () => ({ width, base, centerY, radius, bottom:height-34 });

  function setExploreMode(mode, loading = false) {
    exploreMode = mode;
    labelsDirty = true;
    firstTitles = false;
    labelStarts.clear();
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

  function setTitles(value) {
    titlesVisible = value;
    firstTitles = false;
    if (exploreMode) return;
    labelsDirty = true;
    labelStarts.clear();
    labelBoxes = [];
    clearTimeout(labelTimer);
    schedule();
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
    additions=null;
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
    if (restoreId===undefined) animate(flight);
    else { weight=.68; browse.finished=true; schedule(); }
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
  const nodeOpacity = i => i === selected || focusNeighbors.has(i) || browsePoint(i) ||
    (sparseLinks && stars[i].degree > 0) ? 1 : visibility(data.levels[i],region.zoom);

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
      if (i === selected || focusNeighbors.has(i) || browsePoint(i) || i === latest ||
          labelIds.includes(i) || data.levels[i] >= background || (sparseLinks && star.degree > 0)) points.push(star);
    }
    if (browse || sparseLinks) {
      const edges = [];
      // 「翻一翻」有独立的连线动画。点选时仍只显示当前资产的关联。
      if (!browse) {
        for (let edge = 0; edge < edgeCount; edge++) {
          const a = ends[edge*2], b = ends[edge*2+1];
          if (hidden.has(a) || hidden.has(b)) continue;
          if (selected === null || a === selected || b === selected) edges.push(edge);
        }
      }
      region = { level, background, zoom, points, visible, edges };
      return;
    }
    visible.sort((a,b) => data.levels[b]-data.levels[a]);
    // 覆盖整个球面的关联预算，保留 regionEdges 原有的分层、优先级和选中上限。
    const area = Math.max(width*2*centerY,4*Math.PI*base*base);
    let edges = regionEdges(visible,topology,data,level,area*(count >= 1000 ? .32 : 1),selected,6);
    if (selected !== null) {
      edges = focusEdges.concat(edges.filter(e => ends[e*2] !== selected && ends[e*2+1] !== selected));
    }
    // 保留原有层级与实际拓扑。只给亮点补充候选，仍共用全景线数上限。
    let previewEdges = edges;
    if (selected===null) {
      const candidates = new Set(edges);
      const present = i => !hidden.has(i) && (data.levels[i] >= background || i===latest || labelIds.includes(i));
      for (const p of points) {
        if (!p.hub && p.id!==latest) continue;
        const end = Math.min(data.offsets[p.id+1],data.offsets[p.id]+36);
        for(let k=data.offsets[p.id];k<end;k++) {
          const edge=data.links[k];
          const a=ends[edge*2], b=ends[edge*2+1];
          if (present(a===p.id ? b : a)) candidates.add(edge);
        }
      }
      previewEdges = [...candidates];
    }
    region = { level, background, zoom, points, visible, edges, previewEdges };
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
    if (browse) return;
    const arcWeight = selected===null ? clamp((2.4-scale)/.98,0,1) :
      count<1200 ? clamp((2.15-scale)/.4,0,1) : 0;
    // 全景里已画出的背景点可以承接短弧，交互层级只控制命中和近景细节。
    const previewOpacity = id => data.levels[id] >= region.background ? 1 : nodeOpacity(id);
    const overview = !sparseLinks && arcWeight && selected === null
      ? new Set(overviewArcs(region.previewEdges,stars,topology,previewOpacity,latest,width,height)) : null;
    const subset = overview && arcWeight < 1 ? new Set([...region.edges, ...overview]) : overview;
    for (const edge of subset ?? region.edges) {
      const a = ends[edge*2], b = ends[edge*2+1];
      const left = stars[a], right = stars[b];
      const depth = Math.min(left.view[2],right.view[2]);
      if (depth <= 0 && !sparseLinks) continue;
      const focus = a === selected || b === selected;
      const arc = sparseLinks ? 1 : overview?.has(edge) ? arcWeight : 0;
      const opacity = arc ? previewOpacity : nodeOpacity;
      const alpha = Math.sqrt(Math.min(opacity(a),opacity(b))) * (focus || arc ? 1 : 1-arcWeight);
      if (!alpha) continue;
      // 由端点方向决定弯曲方向。方位接近的两条边走向一致，避免在起点绕成交叉。
      const phi = Math.atan2(right.py-left.py,right.px-left.px);
      const direction = left.px*right.py-left.py*right.px;
      const bend = focus ? -.12*Math.cos(phi-.24) :
        (sparseLinks ? clamp(direction*28,-1,1) : Math.sign(direction || 1))*(.126+.056*left.grain)*arc;
      const path = arcPath(left.view,right.view,radius,bend,left.shell,right.shell);
      paths.push({ a,b,edge,path,focus,alpha,depth,arc });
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
    if (browse || !paths.length) return;
    ctx.save();
    ctx.translate(width/2,centerY);
    ctx.lineJoin = 'round';
    const dim = shade();
    // 全景压低常显线，放大时渐进恢复。主动选中的连线和翻一翻保留原亮度。
    const overview = .46+.54*clamp((scale-1)/2,0,1);
    const background = (1-dim)*(1-.35*clamp((scale-1)/3,0,1)) + dim*.43*(1-.79*clamp((scale-1)/2,0,1));
    for (const { path, focus, alpha, depth, a, b, gradient, arc } of paths) {
      if (focus) {
        ctx.strokeStyle = gradient;
        ctx.lineWidth = Math.max(.62,.78/density);
        // 与已点亮的端点同步，临近层级分界时仍能沿实线找到另一端。
        const depthFade = sparseLinks ? clamp(.65+depth, .35, 1) : clamp(depth/.075,0,1);
        ctx.globalAlpha = .805*weight*Math.max(.65,alpha)*depthFade;
      } else {
        const p = stars[a], q = stars[b];
        const sunlight = Math.max(0, -.32*(p.px+q.px)-.385*(p.py+q.py));
        const distance = Math.hypot(p.px-q.px,p.py-q.py);
        const exposure = .11+.26*p.exposure*q.exposure+.42*sunlight**3+.18*Number(p.hub || q.hub)
          + .44*style.sparse;
        ctx.lineWidth = (.42+.25*style.sparse)*(1-.15*region.dense);
        ctx.strokeStyle = '#ffe2c6';
        ctx.globalAlpha = overview*Math.min(1,alpha*background*exposure*(.74+.26*depth)/(1+distance*1.15))*(1-.42*region.dense);
        if (arc) {
          const line=ctx.createLinearGradient(path[0],path[1],path.at(-2),path.at(-1));
          line.addColorStop(0,'#ffd198');
          line.addColorStop(.46,sparseLinks ? '#f4c98cb8' : '#e9b37e72');
          line.addColorStop(1,'#ffe6c9');
          ctx.strokeStyle=line;
          if (sparseLinks) {
            ctx.lineWidth = 1;
            ctx.globalAlpha = .38+.5*clamp((depth+.32)/.9,0,1);
          } else {
            ctx.lineWidth+=(.61-ctx.lineWidth)*arc;
            const alphaArc=(.51+.31*depth)*alpha*background;
            ctx.globalAlpha+=(alphaArc-ctx.globalAlpha)*arc;
          }
        }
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
    // 低亮度的背面节点和密集点群中的端点也要能辨认，位置与真实节点共用投影。
    if (sparseLinks) {
      ctx.fillStyle = '#ffdfb6';
      for (const {a,b} of paths) {
        for (const id of [a,b]) {
          const point = stars[id];
          ctx.globalAlpha = .72 + .28*clamp(point.view[2],0,1);
          ctx.beginPath();
          ctx.arc(point.x-width/2,point.y-centerY,1.65,0,2*Math.PI);
          ctx.fill();
        }
      }
    }
    ctx.restore();
  }

  function paintLabels(time) {
    labelBoxes = [];
    if (!titlesVisible || animation?.closing || animation?.landing) return;
    const bottom = selected === null ? height-34 : selectionBottom-5;
    // 转动时仅重投影旧标签，停稳后才选取新标题并批量补读。
    if (labelsDirty && !animation && (selected!==null || (!moving && !touching))) {
      labelIds = localTitles(drawn,width,bottom,labelIds,nodeOpacity,selected,scale,latest);
      labelsDirty = false;
      const starts = new Map();
      const missing = [];
      for (const [index,i] of labelIds.entries()) {
        const delay = firstTitles && !reduced?.matches ? 100+600*index : 0;
        if (labelStarts.has(i)) starts.set(i,labelStarts.get(i));
        else if (metadata?.has(ids[i]) || delay) starts.set(i,time+delay);
        if (!metadata?.has(ids[i]) && selected===null) missing.push(ids[i]);
      }
      labelStarts = starts;
      firstTitles = false;
      if (missing.length) void onLabels?.(missing);
    }
    if (!labelIds.length) return;
    const entries=[];
    let fading=false, next=Infinity;
    for (const i of labelIds) {
      const p=stars[i], asset=metadata?.get(ids[i]);
      if (!asset || hidden.has(i) || !p.view) continue;
      const start = labelStarts.get(i) ?? time;
      labelStarts.set(i,start);
      const alpha = reduced?.matches ? 1 : clamp((time-start)/300,0,1);
      if (time<start && !reduced?.matches) next=Math.min(next,start);
      else if (alpha<1) fading=true;
      const guide = i===selected ? selectionGuide(p,width,bottom,centerY) : null;
      // 主点暂时转出视野时，标题跟随现有方向提示，不添加替代节点。
      entries.push({p:guide ? {...p,x:guide.x,y:guide.y,view:[0,0,1]} : p,asset,alpha,primary:i===selected});
    }
    labelBoxes=paintExploreLabels(ctx,entries,{width,bottom});
    clearTimeout(labelTimer);
    if (fading) schedule();
    else if (Number.isFinite(next)) labelTimer=setTimeout(schedule,next-time);
  }
  function paintExploration(time) {
    labelBoxes = [];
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
      if (selected===null || labelIds[0]!==selected) labelsDirty = true;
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
    if (exploreMode) paintExploration(time);
    else paintLabels(time);
    if (!exploreMode && visible && !animation && !moving && !touching && !reduced?.matches) {
      const fresh = additions?.size ? drawn.filter(p=>additions.has(ids[p.id]) && p.view[2]>.1 &&
        p.x>8 && p.x<width-8 && p.y>15 && p.y<(selected===null ? height-36 : selectionBottom-8)).slice(0,6) : [];
      additions=null;
      const target=selected!==null && !selectionGuide(stars[selected],width,selectionBottom,centerY) ? stars[selected] : null;
      const ambient=selected===null && scale<=1.7;
      if (fresh.length || target || ambient) lights?.resume(drawn,visibleNeighbors,width,height,density,target,fresh,ambient);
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
      if (d < lightDistance && (recent || s.id === selected || browsePoint(s.id) || tips.has(s.id) || labelBoxes.some(box => box.id === s.id) || (s.hub && s.view[2] > .32))) {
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
    fit, resize, setPositions, setSuspended, setTitles, nextBrowse, closeBrowse,
    select(i,force=false) {
      if (exploreMode) {
        interrupt();
        clearExploration();
        // 关闭探索后维持手上的视角。新选点沿用现有聚焦过渡。
        if (!Number.isInteger(i)) weight=0;
      }
      const recenter = force && i===selected && !animation?.closing && !animation?.landing;
      if (i !== selected) {
        firstTitles = false;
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
    titleIds: () => (browse ? [browse.center,...browse.neighbors.map(p=>p.id)] :
      titlesVisible ? labelIds : []).map(i=>ids[i]),
    get interacting() { return moving || touching || Boolean(animation); },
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
      clearTimeout(labelTimer);
      if (frame !== null) globalThis.cancelAnimationFrame(frame);
      sky.destroy?.();
      gpu.remove();
      stage.classList.remove('sphere');
      ctx.clearRect(0,0,width,height);
      canvas.setAttribute('aria-label',oldLabel);
    },
  };
}

import { nodeEmphasis } from './node-emphasis.js';
import { bindGestures } from './gestures.js';
import { loadLayout, saveLayout } from './layout-cache.js';
import { detailZoom, firstLevel, includeNeighbors, regionEdges, visibility } from './regions.js';
import { arcPath, clamp, compose, fromTo, identity, interpolate, lens, matrix, pathDistance,
  rotate, sphereLayout, surface, turn } from './sphere.js';
import { createSky } from './sphere-gl.js';

const { Worker, URL, setTimeout, clearTimeout, performance } = globalThis;
const minScale = .6, maxScale = 8;
const focusDirection = surface(.065,.012);
const home = turn(identity,-.16,-.28);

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

export function createLargeCanvas(canvas, topology, events, { layout, camera, metadata, onLabels, onUnavailable } = {}) {
  const doc = canvas.ownerDocument;
  const gpu = doc.createElement('canvas');
  gpu.style.pointerEvents = 'none';
  gpu.setAttribute('aria-hidden','true');
  const gl = gpu.getContext('webgl2',{alpha:false,antialias:false});
  const ctx = canvas.getContext('2d');
  if (!gl || !ctx) return null;
  let sky;
  try {
    sky = createSky(gl);
  } catch (error) {
    if (import.meta.env.DEV) globalThis.console.warn(error);
    return null;
  }
  canvas.before(gpu);
  const stage = canvas.parentElement;
  stage.classList.add('sphere');
  const oldLabel = canvas.getAttribute('aria-label');
  canvas.setAttribute('aria-label','拖动旋转知识图谱，轻点亮点选择资产，轻点密集区域放大，双指缩放。可通过搜索查找资产。');
  const { ids, ends, priorities } = topology;
  const count = ids.length, edgeCount = priorities.length;
  const emphasis = nodeEmphasis(count,edgeCount*2);
  const packed = new Float32Array(count*8);
  const hidden = new Set(), labelWidths = new Map();
  const started = performance.now();
  let selected = null, disposed = false, firstPaint = true;
  let width = 0, height = 0, centerY = 0, density = 1, base = 1, radius = 1;
  let restoredId = camera?.selectedId;
  let scale = camera?.large ? clamp(camera.scale,minScale,maxScale) : 1;
  let orientation = camera?.orientation ?? home;
  let motionTimer, moving = false, frame = null, animation = null;
  let data, stars, mapRadius, region, drawn = [], paths = [], tips = new Set();
  let labelStarts = new Map(), labelBoxes = [];
  const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
  const nodeOpacity = i => i === selected ? 1 : visibility(data.levels[i],region.zoom);
  const nodeRadius = i => 2 + stars[i].degree/(stars[i].degree+6)*3 + scale*.4;

  function schedule() {
    if (!disposed && !doc.hidden && stars && width && height && frame === null) {
      frame = globalThis.requestAnimationFrame(draw);
    }
  }
  function motion() {
    moving = true;
    clearTimeout(motionTimer);
    motionTimer = setTimeout(() => { moving = false; schedule(); },110);
    schedule();
  }
  function scaleChanged(show = false) {
    events.zoom(Math.log(scale/minScale)/Math.log(maxScale/minScale)*100,Math.round(scale*100),show);
    schedule();
  }
  function aim(i, target = scale, animate = true) {
    const normal = rotate(stars[i].normal,matrix(orientation));
    const next = compose(fromTo(normal, target < 2 ? focusDirection : [0,0,1]),orientation);
    if (!animate || reduced?.matches) {
      orientation = next;
      scale = target;
      animation = null;
      scaleChanged();
      return;
    }
    animation = { start:performance.now(), from:orientation, to:next, scale, target };
    schedule();
  }
  function advance(time) {
    if (!animation) return;
    const { start, from, to, scale:initial, target } = animation;
    const t = clamp((time-start)/430,0,1);
    const ease = t*t*(3-2*t);
    orientation = interpolate(from,to,ease);
    scale = initial+(target-initial)*ease;
    if (t === 1) animation = null;
    if (target !== initial) scaleChanged();
    schedule();
  }
  function fit() {
    animation = null;
    scale = 1;
    orientation = home;
    scaleChanged();
  }
  function setPositions(nextLayout) {
    if (disposed) return;
    data = nextLayout;
    const sphere = sphereLayout(topology,data,emphasis.bright);
    stars = sphere.stars;
    sky.setSurface(stars);
    mapRadius = sphere.radius;
    region = null;
    if (selected !== null) aim(selected,scale,false);
    scaleChanged();
  }
  function resize() {
    const box = canvas.getBoundingClientRect();
    const d = Math.min(3,globalThis.devicePixelRatio || 1);
    const center = stage.getBoundingClientRect().height/2;
    if (disposed || (width === box.width && height === box.height && density === d && centerY === center)) return;
    centerY = center;
    width = box.width;
    height = box.height;
    density = d;
    base = Math.max(1,Math.min(width*.466,centerY*.922));
    for (const layer of [canvas,gpu]) {
      layer.width = Math.round(width*d);
      layer.height = Math.round(height*d);
    }
    ctx.setTransform(d,0,0,d,0,0);
    gl.viewport(0,0,gpu.width,gpu.height);
    region = null;
    schedule();
  }
  function pinch(before,after,target) {
    animation = null;
    const next = clamp(target,minScale,maxScale);
    function under(point, zoom) {
      return surface((point.x-width/2)/(base*zoom),(point.y-centerY)/(base*zoom));
    }
    orientation = compose(fromTo(under(before,scale),under(after,next)),orientation);
    scale = next;
    motion();
    scaleChanged(true);
  }
  function zoom(target, x=width/2, y=centerY) {
    pinch({x,y},{x,y},target);
  }

  // 旋转不改变层级与关联排序。高密度时只收敛最细的真实背景点。
  function updateRegion() {
    const zoom = detailZoom(count,width,2*centerY,1.25*radius/mapRadius);
    const level = firstLevel(zoom);
    const background = count <= 6000 ? 4 : Math.min(level,firstLevel(radius/mapRadius/3.5));
    if (region && region.level === level && region.background === background) {
      region.zoom = zoom;
      return;
    }
    const visible = [], points = [];
    for (const star of stars) {
      const i = star.id;
      if (hidden.has(i)) continue;
      if (i === selected || data.levels[i] >= level) visible.push(i);
      if (i === selected || data.levels[i] >= background) points.push(star);
    }
    visible.sort((a,b) => data.levels[b]-data.levels[a]);
    // 覆盖整个球面的关联预算，保留 regionEdges 原有的分层、优先级和选中上限。
    const area = Math.max(width*2*centerY,4*Math.PI*base*base);
    const edges = regionEdges(visible,topology,data,level,area,selected);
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
  }
  function paintStars() {
    let j = 0;
    // 每个可见资产只上传一次，0 普通、1 强光、2 关联端点、3 选中。
    for (const s of drawn) {
      packed[j++] = s.px;
      packed[j++] = s.py;
      packed[j++] = s.view[2];
      packed[j++] = s.grain;
      packed[j++] = s.degree/(s.degree+5);
      packed[j++] = nodeOpacity(s.id);
      packed[j++] = s.id === selected ? 3 : tips.has(s.id) ? 2 : Number(s.hub);
      packed[j++] = s.exposure;
    }
    sky.draw(packed,drawn.length,{ width,height,centerY,radius,zoom:scale,density,selected,count:region.points.length,rotation:matrix(orientation) });
  }
  function paintEdges() {
    ctx.save();
    ctx.translate(width/2,centerY);
    ctx.lineJoin = 'round';
    for (const { path, focus, alpha, depth, a, b } of paths) {
      if (focus) {
        const gradient = ctx.createLinearGradient(path[0],path[1],path.at(-2),path.at(-1));
        const length = Math.hypot(path.at(-2)-path[0],path.at(-1)-path[1]);
        const start = Math.min(.28,(a === selected ? 4 : 1.3)/length);
        const end = Math.min(.28,(b === selected ? 4 : 1.3)/length);
        gradient.addColorStop(start,'#ffe5bb00');
        gradient.addColorStop(start+.02,'#ffe5bb');
        gradient.addColorStop(.48,'#fca85cac');
        gradient.addColorStop(.98-end,'#ffcd90');
        gradient.addColorStop(1-end,'#ffcd9000');
        ctx.lineWidth = .62;
        ctx.strokeStyle = gradient;
        ctx.globalAlpha = .93*alpha;
      } else {
        const p = stars[a], q = stars[b];
        const sunlight = Math.max(0, -.32*(p.px+q.px)-.385*(p.py+q.py));
        const distance = Math.hypot(p.px-q.px,p.py-q.py);
        const exposure = .11+.26*p.exposure*q.exposure+.42*sunlight**3+.18*Number(p.hub || q.hub)
          + .44*Math.max(0,1-count/850);
        ctx.lineWidth = .42;
        ctx.strokeStyle = '#ffe2c6';
        ctx.globalAlpha = Math.min(1,alpha*(selected === null ? 1 : .43)*exposure*(.74+.26*depth)/(1+distance*1.15));
      }
      ctx.beginPath();
      ctx.moveTo(path[0],path[1]);
      for (let i = 2; i < path.length; i += 2) ctx.lineTo(path[i],path[i+1]);
      ctx.stroke();
    }
    ctx.restore();
  }

  function paintLabels(time) {
    const near = clamp((scale-2.55)/.65,0,1);
    labelBoxes = [];
    if (!near) {
      labelStarts.clear();
      return;
    }
    const missing = [], nextStarts = new Map();
    const bottom = selected === null ? height-16 : 2*centerY-10;
    const limit = clamp(Math.round(width*bottom/12000),1,moving ? 12 : 80);
    const candidates = region.visible;
    let inspected = 0, fading = false;
    ctx.font = '12px -apple-system, PingFang SC, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#0d0e14e6';
    // 选中标题优先，不让普通标签盖住其他标签或暖色端点。
    for (let j = selected === null ? 0 : -1; j < candidates.length; j++) {
      const i = j < 0 ? selected : candidates[j];
      if (j >= 0 && i === selected) continue;
      const p = stars[i];
      if (p.view[2] <= 0 || p.x < 0 || p.x > width || p.y < 10 || p.y > bottom || nodeOpacity(i) <= 0) continue;
      if (++inspected > (moving ? 32 : 120)) break;
      const title = metadata?.get(ids[i])?.title;
      if (!title) {
        if (!moving && !animation && missing.length < Math.min(60,limit*2)) missing.push(ids[i]);
        continue;
      }
      const chars = Array.from(title);
      const label = chars.length <= 15 ? title : chars.slice(0,14).join('')+'…';
      let w = labelWidths.get(label);
      if (w === undefined) {
        w = ctx.measureText(label).width;
        labelWidths.set(label,w);
        if (labelWidths.size > 600) labelWidths.delete(labelWidths.keys().next().value);
      }
      const x = clamp(p.x,w/2+4,width-w/2-4);
      const y = p.y+nodeRadius(i)+5;
      const box = { id:i, l:x-w/2-4, r:x+w/2+4, t:y-2, b:y+16 };
      if (box.b > bottom) continue;
      if (i !== selected && labelBoxes.some(b => box.l<b.r && box.r>b.l && box.t<b.b && box.b>b.t)) continue;
      if (i !== selected && drawn.some(s => s.id !== i && (s.hub || tips.has(s.id) || s.id === selected) &&
        s.view[2] > .1 && s.x > box.l-5 && s.x < box.r+5 && s.y > box.t-5 && s.y < box.b+5)) continue;
      labelBoxes.push(box);
      const start = labelStarts.get(i) ?? time;
      nextStarts.set(i,start);
      const reveal = reduced?.matches ? 1 : clamp((time-start)/170,0,1);
      if (i !== selected && reveal < 1) fading = true;
      ctx.globalAlpha = i === selected ? 1 : nodeOpacity(i)*near*reveal;
      ctx.fillStyle = i === selected ? '#ffdbac' : '#d2cec9';
      ctx.strokeText(label,x,y);
      ctx.fillText(label,x,y);
      ctx.globalAlpha = 1;
      if (labelBoxes.length >= limit) break;
    }
    labelStarts = nextStarts;
    if (missing.length) onLabels?.(missing);
    if (fading) schedule();
  }
  function draw(time) {
    frame = null;
    if (disposed || !stars || !width || !height || doc.hidden) return;
    advance(time);
    radius = base*scale;
    updateRegion();
    // 仅标题渐显或元数据补齐时不重复投影和绘制三维纹理。
    if (region.orientation !== orientation || region.radius !== radius) {
      project();
      prepareEdges();
      paintStars();
      region.orientation = orientation;
      region.radius = radius;
    }
    ctx.clearRect(0,0,width,height);
    paintEdges();
    paintLabels(time);
    if (firstPaint) {
      firstPaint = false;
      if (import.meta.env.DEV) globalThis.console.info('Graph first GPU frame '+JSON.stringify({ count,edgeCount,ms:performance.now()-started }));
    }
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
      if (d < lightDistance && (s.id === selected || tips.has(s.id) || (s.hub && s.view[2] > .32))) {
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
    if (!best || distance > 8 || (distance > 3 && hitEdge(x,y))) return null;
    const crowded = next < 10 || next-distance < 4 || best.view[2] < .24;
    return { id:best.id, enlarge:crowded && scale < maxScale-.01 };
  }
  const unbind = bindGestures(canvas,{
    get scale() { return scale; },
    dragThreshold:type => type === 'mouse' ? 4 : 8,
    hitNode, hitEdge, zoom, pinch,
    press() { animation = null; },
    move(_,dx,dy) {
      if (selected !== null) events.tap(null);
      animation = null;
      orientation = turn(orientation,dx/radius,dy/radius);
      motion();
    },
    tap(point,edge) {
      if (point?.enlarge) {
        if (selected !== null) events.tap(null);
        aim(point.id,scale < 1.9 ? 3.5 : Math.min(maxScale,scale*2.35));
      } else {
        events.tap(point && point.id !== selected ? point : null,edge);
      }
    },
  });
  const observer = new globalThis.ResizeObserver(resize);
  observer.observe(canvas);
  observer.observe(stage);
  resize();
  const onVisibilityChange = () => {
    if (doc.hidden && frame !== null) {
      globalThis.cancelAnimationFrame(frame);
      frame = null;
    } else {
      region = null;
      schedule();
    }
  };
  doc.addEventListener('visibilitychange',onVisibilityChange);
  const lost = event => { event.preventDefault(); onUnavailable?.(); };
  gpu.addEventListener('webglcontextlost',lost);
  events.stats({count,links:edgeCount});
  setPositions(layout);
  if (frame !== null) {
    globalThis.cancelAnimationFrame(frame);
    draw(performance.now());
  }
  return {
    associationCount: id => hidden.size ? null : stars[id].degree,
    fit, resize, setPositions,
    select(i,locate=false) {
      selected = Number.isInteger(i) ? i : null;
      animation = null;
      region = null;
      if (selected !== null && (locate || restoredId !== ids[selected])) aim(selected);
      restoredId = null;
      schedule();
    },
    snapshot() { return { large:true, selectedId:ids[selected], orientation:animation?.to ?? orientation, scale:animation?.target ?? scale }; },
    redraw:schedule,
    remove(i) { hidden.add(i); region = null; schedule(); },
    slider:value => zoom(minScale*Math.exp(value/100*Math.log(maxScale/minScale))),
    change:factor => zoom(scale*factor),
    destroy() {
      if (disposed) return;
      disposed = true;
      observer.disconnect();
      unbind();
      doc.removeEventListener('visibilitychange',onVisibilityChange);
      gpu.removeEventListener('webglcontextlost',lost);
      clearTimeout(motionTimer);
      if (frame !== null) globalThis.cancelAnimationFrame(frame);
      sky.destroy();
      gpu.remove();
      stage.classList.remove('sphere');
      ctx.clearRect(0,0,width,height);
      canvas.setAttribute('aria-label',oldLabel);
    },
  };
}

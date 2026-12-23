import { createSpacing } from './flat-spacing.js';
import { detailOpacity } from './flat-detail.js';
import { createDragStep } from './flat-motion.js';
import { bindGestures } from './gestures.js';
import { dotScale, layerOpacity, overviewRadius } from './flat-layout.js';
import { createFlatLabels } from './flat-labels.js';
import { selectionGuide } from './sphere-detail.js';

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const maxZoom = 3.2;

// 只读取已有全景和按需加载的标题。平面坐标和拖动速度不写入球面布局。
export function createFlatCanvas(canvas, topology, events, {
  model, layout, metadata, onLabels, camera, titlesVisible, initiallySuspended,
}) {
  const ctx = canvas.getContext('2d');
  const doc = canvas.ownerDocument;
  const { ids } = topology;
  const { nodes, layers, detail, ends = topology.ends } = model;
  let step = model.step;
  const sizePivot = detail ? Math.max(3, 1.2 * (topology.totalEdges ?? ends.length / 2) * 2 / nodes.length) : 0;
  let spacingDirty = true;
  const spread = detail && createSpacing(nodes.length);
  const buckets = Array.from({length:12},()=>[]);
  const selectable = [];
  const linked = new Set();
  const labels = createFlatLabels(ctx, ids, metadata, onLabels);
  let width = 0, height = 0, fitScale = 1, minZoom = .045;
  let { cx = 0, cy = 0, scale = 1, fitted = true } = camera ?? {};
  let suspended = initiallySuspended, disposed = false, touching = false;
  let selected = null, hot = null, held = null, energy = 0;
  let frame = null, lastTime = 0, visible = [];
  const hidden = new Set();
  const span = Math.min(9000, (nodes.length - 1) * 180);
  const interval = span / Math.max(1, nodes.length - 1);
  let playing = false, elapsed = Infinity;
  // 拓扑按创建时间升序排列，回放从已经出现的相邻资产长出。
  const origins = Uint32Array.from(nodes, p => p.id);
  for (let i = 0; i < ends.length; i += 2) {
    const a = ends[i], b = ends[i + 1];
    const later = Math.max(a, b);
    origins[later] = Math.min(origins[later], a, b);
  }

  function schedule() {
    if (!disposed && !suspended && !doc.hidden && frame === null) {
      frame = globalThis.requestAnimationFrame(draw);
    }
  }
  function scaleChanged(show = false) {
    spacingDirty = true;
    const value = 100 * Math.log(scale / minZoom) / Math.log(maxZoom / minZoom);
    events.zoom(value, Math.round(scale * 100), show);
    events.homeChanged(!fitted);
    schedule();
  }
  function measure() {
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const p of nodes) {
      left = Math.min(left,p.x);
      right = Math.max(right,p.x);
      top = Math.min(top,p.y);
      bottom = Math.max(bottom,p.y);
    }
    fitScale = Math.min(nodes.length < 4 ? 1.45 : maxZoom,
      Math.max(1,width-38) / Math.max(1,right-left),
      Math.max(1,height-38) / Math.max(1,bottom-top));
    minZoom = Math.min(.045, fitScale / 2);
    if (fitted) {
      cx = (left + right) / 2;
      cy = (top + bottom) / 2;
      scale = fitScale;
    } else scale = clamp(scale,minZoom,maxZoom);
    scaleChanged();
  }
  function stopDrag() {
    if (!detail) return;
    step = model.step;
    energy = 0;
  }
  function fit() {
    stopDrag();
    fitted = true;
    measure();
  }
  function resize() {
    if (disposed || suspended) return;
    const box = canvas.getBoundingClientRect();
    if (!box.width || !box.height) return;
    width = box.width;
    height = box.height;
    const ratio = Math.min(nodes.length > 2000 ? 2 : 3, globalThis.devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    measure();
  }
  function zoom(next, x = width/2, y = height/2) {
    const target = clamp(next, minZoom, maxZoom);
    cx += (x - width/2) * (1/scale - 1/target);
    cy += (y - height/2) * (1/scale - 1/target);
    scale = target;
    fitted = false;
    scaleChanged(true);
  }
  function playback(play, time) {
    spacingDirty = true;
    playing = play;
    elapsed = time;
    events.play(play, time === Infinity);
    schedule();
  }

  function stroke(p,q) {
    if (!p.alpha || !q.alpha) return;
    if (Math.max(p.sx,q.sx) < 0 || Math.min(p.sx,q.sx) > width ||
        Math.max(p.sy,q.sy) < 0 || Math.min(p.sy,q.sy) > height) return;
    ctx.moveTo(p.sx,p.sy);
    ctx.lineTo(q.sx,q.sy);
  }
  // 按透明度合批。两端都进入视野才绘制普通边，长线淡化，选中时另外画全邻接。
  function detailLinks(active, stops) {
    for (const bucket of buckets) bucket.length=0;
    selectable.length=0;
    for (const e of detail.edgesForDraw) {
      if (detail.edgeStart[e]>=stops && detail.edgeStart[e]>=0) break;
      const a=ends[2*e], b=ends[2*e+1];
      const p=nodes[a], q=nodes[b];
      if (!p.alpha || !q.alpha) continue;
      if (p===active || q===active) {
        if (events.selectEdges!==false) selectable.push({a,b});
        continue;
      }
      if (!p.inset || !q.inset) continue;
      const length=Math.hypot(p.sx-q.sx,p.sy-q.sy);
      const weight=1-.72*detailOpacity(0,(length-66)*.16/145);
      const opacity=Math.min(p.alpha,q.alpha,detailOpacity(detail.edgeStart[e],stops))
        * Math.min(p.inset,q.inset)*weight;
      if (!opacity) continue;
      buckets[Math.ceil(opacity*buckets.length)-1].push(e);
      if (events.selectEdges!==false && opacity>=.12) selectable.push({a,b});
    }
    for (const [index,bucket] of buckets.entries()) {
      if (!bucket.length) continue;
      ctx.globalAlpha=(index+1)/buckets.length*(active ? .32 : 1);
      ctx.beginPath();
      for (const e of bucket) stroke(nodes[ends[2*e]],nodes[ends[2*e+1]]);
      ctx.stroke();
    }
  }

  function links(active, stops) {
    ctx.lineWidth = .86;
    ctx.strokeStyle = '#3F3F3F';
    if (detail) detailLinks(active,stops);
    else for (const layer of layers) {
      const opacity = layerOpacity(layer.start, stops);
      if (!opacity) break;
      ctx.globalAlpha = opacity * (active ? .32 : 1);
      ctx.beginPath();
      for (const {a,b} of layer.edges) {
        if (a !== active?.id && b !== active?.id) stroke(nodes[a],nodes[b]);
      }
      ctx.stroke();
    }
    // 选中时直接从邻接表读取，避免只显示当前缩放层中的少量关联。
    if (!active) return;
    const { offsets, links } = detail ?? layout;
    ctx.beginPath();
    for (let j = offsets[active.id]; j < offsets[active.id+1]; j++) {
      const i = links[j] * 2;
      const other = nodes[ends[i] === active.id ? ends[i+1] : ends[i]];
      other.lit = true;
      stroke(active, other);
    }
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2;
    ctx.stroke();
  }
  function draw(time) {
    frame = null;
    if (disposed || suspended || !width || !height) return;
    const dt = clamp(time - lastTime, 1, 34);
    lastTime = time;
    if (playing || energy > .001) spacingDirty = true;
    if (playing) {
      elapsed += dt;
      if (elapsed >= span + 400) playback(false, Infinity);
    }
    if (energy > .001) {
      step(energy,held);
      if (!held) energy *= .94;
      if (energy <= .001) stopDrag();
    }
    const active = held ?? hot ?? selected;
    ctx.clearRect(0,0,width,height);
    const stops = Math.log2(scale / fitScale);
    const factor = dotScale(scale / fitScale) * (detail ? .86+.14*detailOpacity(0,stops*.16/3) : 1);
    linked.clear();
    if (detail && active) {
      for (let j=detail.offsets[active.id];j<detail.offsets[active.id+1];j++) {
        const i=detail.links[j]*2;
        linked.add(ends[i]===active.id ? ends[i+1] : ends[i]);
      }
    }
    visible = [];
    for (const p of nodes) {
      const growth = hidden.has(p.id) ? 0 : elapsed === Infinity ? 1 :
        1 - (1-clamp((elapsed - interval*p.id) / 400,0,1)) ** 3;
      p.lit = p === active || linked.has(p.id);
      p.alpha = detail && !p.lit && p!==selected ? growth*detailOpacity(detail.pointStart[p.id],stops) : growth;
      if (!p.alpha) continue;
      const origin = nodes[origins[p.id]];
      p.sx = width/2 + (origin.x + (p.x-origin.x) * growth - cx) * scale;
      p.sy = height/2 + (origin.y + (p.y-origin.y) * growth - cy) * scale;
      p.r = overviewRadius(p.degree, factor, sizePivot);
      const padding = detail ? 36 : 8;
      if (p.sx >= -padding && p.sy >= -padding && p.sx <= width+padding && p.sy <= height+padding) {
        visible.push(p);
      } else if (detail) p.inset=0;
    }
    if (detail) {
      spread(visible,width,height,scale/fitScale,held ?? hot,spacingDirty);
      spacingDirty = false;
      for (const p of visible) p.inset = detailOpacity(0,Math.min(p.sx,p.sy,width-p.sx,height-p.sy)*.16/12);
    }
    links(active, stops);
    if (selected) {
      const bottom = Math.min(height,events.selectionTop());
      events.indicate(selectionGuide({x:selected.sx,y:selected.sy,view:[0,0,1]},width,bottom,height/2));
    }
    ctx.fillStyle = '#B3B3B3';
    for (const p of visible) {
      ctx.globalAlpha = p.alpha * (active && !p.lit ? .38 : 1);
      ctx.beginPath();
      ctx.arc(p.sx,p.sy,p.r,0,Math.PI*2);
      ctx.fill();
      if (p === active) {
        ctx.beginPath();
        ctx.arc(p.sx,p.sy,p.r+4,0,Math.PI*2);
        ctx.lineWidth = 1;
        ctx.strokeStyle = '#B3B3B3';
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    const fading = labels.draw(visible,active,{width,height,scale,fitScale,dt,titlesVisible});
    if (playing || (!held && energy > .001) || fading) schedule();
  }

  function hitNode(x,y) {
    const label = labels.hitNode(x,y);
    if (label && !hidden.has(label.id)) return label;
    let best = null, distance = 8;
    for (const p of visible) {
      if (hidden.has(p.id) || (detail && p.alpha<.35)) continue;
      const d = Math.hypot(p.sx-x,p.sy-y);
      if (d < distance) { best = p; distance = d; }
    }
    return best;
  }
  function hitEdge(x,y) {
    let best = null, distance = 4;
    const active = held ?? hot ?? selected;
    const candidates = detail ? [{start:-Infinity, edges:selectable}] : layers;
    for (const layer of candidates) {
      const shown = layerOpacity(layer.start,Math.log2(scale / fitScale)) >= .12;
      for (const edge of layer.edges) {
        const p = nodes[edge.a], q = nodes[edge.b];
        if ((!shown && p !== active && q !== active) || !p.alpha || !q.alpha) continue;
        const dx = q.sx-p.sx, dy = q.sy-p.sy;
        const t = ((x-p.sx)*dx+(y-p.sy)*dy) / (dx*dx+dy*dy);
        if (!(t > 0 && t < 1)) continue;
        const d = Math.hypot(p.sx+t*dx-x,p.sy+t*dy-y);
        if (d < distance) {
          const key = Math.min(edge.a,edge.b)*ids.length+Math.max(edge.a,edge.b);
          best = { ...edge, evidence:topology.evidence?.get(key) };
          distance = d;
        }
      }
    }
    return best;
  }
  const unbind = bindGestures(canvas,{
    get scale() { return scale; },
    hitNode, hitEdge, zoom, selectEdges: events.selectEdges,
    press() { stopDrag(); touching = true; },
    idle() { touching = false; },
    hover(point) { if (point !== hot) { hot = point; schedule(); } },
    move(point,dx,dy) {
      spacingDirty = true;
      if (point) {
        if (!step) step = createDragStep(point, nodes, detail, ends);
        held = point;
        point.x += dx / scale;
        point.y += dy / scale;
        energy = .3;
      } else {
        cx -= dx / scale;
        cy -= dy / scale;
      }
      fitted = false;
      events.homeChanged(true);
      schedule();
    },
    release() { held = hot = null; schedule(); },
    tap: events.tap,
  });
  const observer = new globalThis.ResizeObserver(resize);
  observer.observe(canvas);
  doc.addEventListener('visibilitychange',schedule);
  events.stats({ count:ids.length, links:topology.totalEdges ?? ends.length/2 });
  resize();
  return {
    fit, resize, redraw:schedule, titleIds:labels.titleIds,
    associationCount:id => hidden.size ? null : nodes[id].degree,
    get interacting() { return touching || energy > .001; },
    snapshot:()=>({large:true,flat:true,cx,cy,scale,fitted,selectedId:ids[selected?.id]}),
    setPositions(next) { layout = next; schedule(); },
    setTitles(value) { titlesVisible = value; schedule(); },
    setSuspended(value) {
      if (suspended === value) return;
      suspended = value;
      if (value) {
        stopDrag();
        globalThis.cancelAnimationFrame(frame);
        frame = null;
      }
      else resize();
    },
    select(id,locate = false) {
      selected = nodes[id] ?? null;
      if (selected && elapsed !== Infinity) playback(false,Infinity);
      if (selected && locate) {
        cx = selected.x;
        cy = selected.y;
        fitted = false;
        zoom(Math.max(scale,1.1));
      }
      schedule();
    },
    remove(i) { spacingDirty = true; hidden.add(i); if (hot?.id === i) hot = null; schedule(); },
    slider:value => zoom(minZoom * Math.exp(value/100 * Math.log(maxZoom/minZoom))),
    change:factor => zoom(scale * factor),
    toggleGrowth() {
      if (elapsed === Infinity) fit();
      playback(!playing,elapsed === Infinity ? 0 : elapsed);
    },
    destroy() {
      stopDrag();
      disposed = true;
      observer.disconnect();
      unbind();
      labels.destroy();
      doc.removeEventListener('visibilitychange',schedule);
      if (frame !== null) globalThis.cancelAnimationFrame(frame);
      ctx.clearRect(0,0,width,height);
    },
  };
}

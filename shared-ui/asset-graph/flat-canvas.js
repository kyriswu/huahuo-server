import { bindGestures } from './gestures.js';
import { createFlatStep, dotScale, layerOpacity, overviewRadius } from './flat-layout.js';
import { createFlatLabels } from './flat-labels.js';
import { createDragStep } from './flat-motion.js';
import { createFlatDots } from './flat-gl.js';
import { detailZoom, visibility } from './regions.js';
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
  const { nodes, radius } = model;
  let { layers, detail:adjacent, ends = topology.ends } = model;
  let step = model.step;
  const fill = .69+.31*clamp(Math.log(nodes.length/8)/Math.log(58),0,1);
  const crowd = clamp(Math.log(nodes.length/80)/Math.log(3000/80),0,1);
  const labels = createFlatLabels(ctx, ids, metadata, onLabels);
  let width = 0, height = 0, fitScale = 1, minZoom = .045;
  let { cx = 0, cy = 0, scale = 1, fitted = true } = camera ?? {};
  let suspended = initiallySuspended, disposed = false, touching = false;
  let selected = null, hot = null, held = null, energy = 0;
  let frame = null, lastTime = 0, visible = [];
  let pendingRelations, addedRelations, fadeStart, relationFade = 1;
  // Small graphs already reach the display's refresh rate with Canvas2D.
  let dots = nodes.length >= 5000 ? createFlatDots(doc,nodes.length,schedule) : null;
  const hidden = new Set();
  const span = Math.min(9000, (nodes.length - 1) * 180);
  const interval = span / Math.max(1, nodes.length - 1);
  let playing = false, elapsed = Infinity;
  let origins;
  // 回放开始时固定起点，补全关系不会改变正在播放的点。
  function startGrowth() {
    origins = Uint32Array.from(nodes,p => p.id);
    for (let i=0; i<ends.length; i+=2) {
      const a = ends[i], b = ends[i+1];
      const later = Math.max(a,b);
      origins[later] = Math.min(origins[later],a,b);
    }
    fit();
  }

  function applyRelations(time) {
    const result = pendingRelations;
    pendingRelations = null;
    layers = model.layers = [...layers,...result.layers.map(layer => ({...layer,added:true}))]
      .sort((a,b)=>a.start-b.start);
    adjacent = model.detail = result.detail;
    ends = model.ends = result.ends;
    step = model.step = createFlatStep(nodes,adjacent,ends);
    energy = 0;
    // 补全时不重建画布或重算镜头。已出现的边不动，只淡入新增可见关系。
    if (time !== undefined && (held || hot || selected || scale > fitScale) &&
        !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      addedRelations = result.added;
      fadeStart = time;
    }
  }

  function schedule() {
    if (!disposed && !suspended && !doc.hidden && frame === null) {
      frame = globalThis.requestAnimationFrame(draw);
    }
  }
  function scaleChanged(show = false) {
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
      fill*Math.max(1,width-42) / Math.max(2*radius,right-left),
      fill*Math.max(1,height-80) / Math.max(2*radius,bottom-top));
    minZoom = Math.min(.045, fitScale / 2);
    if (fitted) {
      cx = (left + right) / 2;
      cy = (top + bottom) / 2;
      scale = fitScale;
    } else scale = clamp(scale,minZoom,maxZoom);
    scaleChanged();
  }
  function fit() {
    fitted = true;
    measure();
  }
  function resize() {
    if (disposed || suspended) return;
    const box = canvas.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const ratio = Math.min(nodes.length > 2000 ? 2 : 3, globalThis.devicePixelRatio || 1);
    const pixelsX = Math.round(box.width * ratio), pixelsY = Math.round(box.height * ratio);
    if (width === box.width && height === box.height && canvas.width === pixelsX && canvas.height === pixelsY) {
      schedule();
      return;
    }
    width = box.width;
    height = box.height;
    canvas.width = pixelsX;
    canvas.height = pixelsY;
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
    playing = play;
    elapsed = time;
    events.play(play, time === Infinity);
    schedule();
  }

  // 前景使用真实邻接表。对比全景绘制层的短线时，两者不共享名额。
  function neighbor(id,j) {
    const k = (adjacent ?? layout).links[j]*2;
    return nodes[ends[k] === id ? ends[k+1] : ends[k]];
  }

  function locatePoint(p) {
    const room = clamp(events.selectionTop(),height/2,height);
    const limits = [];
    for (let j=(adjacent ?? layout).offsets[p.id]; j<(adjacent ?? layout).offsets[p.id+1]; j++) {
      const q = neighbor(p.id,j);
      if (!hidden.has(q.id)) limits.push(Math.min(
        (width/2-22)/Math.abs(p.x-q.x), (room/2-32)/Math.abs(p.y-q.y)));
    }
    limits.sort((a,b)=>b-a);
    // 只用于取景，关联点与总数不做截断。没有邻居时保留一小片上下文。
    const target = limits.length ? limits[Math.min(5,limits.length)-1] : fitScale*2.4;
    zoom(Math.max(fitScale,Math.min(fitScale*3.2,target)));
    cx = p.x;
    cy = p.y + (height-room)/(2*scale);
  }

  function edgeStrength(p,q,focus,first) {
    const fade = Math.min(p.margin,q.margin);
    if (!fade || focus) return fade;
    const d = Math.hypot(p.sx-q.sx,p.sy-q.sy);
    const reach = Math.min(width,height)*(first ? .85 : .32-.12*crowd);
    return fade * clamp((reach-d)/(reach*.48),0,1);
  }
  function stroke(p,q,opacity,gradient) {
    if (!opacity) return;
    if (gradient) {
      const line = ctx.createLinearGradient(p.sx,p.sy,q.sx,q.sy);
      line.addColorStop(0,'#d7d7d7');
      line.addColorStop(.52,'#bcbcbcb9');
      line.addColorStop(1,'#d7d7d7');
      ctx.strokeStyle = line;
    }
    ctx.globalAlpha = opacity;
    ctx.beginPath();
    ctx.moveTo(p.sx,p.sy);
    ctx.lineTo(q.sx,q.sy);
    ctx.stroke();
  }
  function links(active, stops) {
    ctx.lineWidth = nodes.length < 150 ? .8 : .64;
    for (const layer of layers) {
      const opacity = layerOpacity(layer.start, stops);
      if (!opacity) break;
      const first = layer === layers[0];
      const fade = opacity * (active ? .24 : 1) * (first ? .53-.09*crowd : .42) *
        (layer.added ? relationFade : 1);
      if (!fade) continue;
      ctx.strokeStyle = '#848484';
      for (const {a,b} of layer.edges) {
        const p = nodes[a], q = nodes[b];
        if (active === p || active === q) continue;
        const strength = edgeStrength(p,q,false,first);
        if (strength) stroke(p,q,fade*strength,first);
      }
    }
    if (!active) return;
    const {offsets,links} = adjacent ?? layout;
    const degree = active.degree;
    const power = .8/Math.sqrt(1+.036*Math.max(0,degree-6));
    ctx.lineWidth = .9;
    for (let j=offsets[active.id]; j<offsets[active.id+1]; j++) {
      const q = neighbor(active.id,j);
      const strength = addedRelations?.[links[j]] ? relationFade : 1;
      q.lit = strength;
      stroke(active,q,power*edgeStrength(active,q,true)*strength,true);
    }
  }
  function draw(time) {
    frame = null;
    if (disposed || suspended || !width || !height) return;
    const dt = clamp(time - lastTime, 1, 34);
    lastTime = time;
    if (playing) {
      elapsed += dt;
      if (elapsed >= span + 400) playback(false, Infinity);
    }
    if (energy > .001) {
      step(energy,held);
      if (!held) {
        energy *= .94;
        if (energy <= .001) step = model.step;
      }
    }
    if (pendingRelations && !touching && energy <= .001 && !playing) applyRelations(time);
    if (addedRelations) {
      const t = clamp((time-fadeStart)/240,0,1);
      relationFade = t*t*(3-2*t);
      if (t === 1) addedRelations = null;
    }
    const active = held ?? hot ?? selected;
    ctx.clearRect(0,0,width,height);
    const factor = dotScale(scale / fitScale);
    const detail = detailZoom(nodes.length,width,height,scale);
    const close = clamp(Math.log2(scale/fitScale)/3,0,1);
    visible = [];
    for (const p of nodes) {
      p.alpha = hidden.has(p.id) ? 0 : elapsed === Infinity ? 1 :
        1 - (1-clamp((elapsed - interval*p.id) / 400,0,1)) ** 3;
      if (!p.alpha) { p.margin = 0; continue; }
      const origin = p.alpha === 1 ? p : nodes[origins[p.id]];
      p.sx = width/2 + (origin.x + (p.x-origin.x) * p.alpha - cx) * scale;
      p.sy = height/2 + (origin.y + (p.y-origin.y) * p.alpha - cy) * scale;
      p.lit = p === active ? 1 : 0;
      const margin = Math.min(p.sx,p.sy,width-p.sx,height-p.sy);
      p.margin = p.alpha * clamp((margin+12)/32,0,1);
      if (p.sx >= -8 && p.sy >= -8 && p.sx <= width+8 && p.sy <= height+8) visible.push(p);
    }
    links(active, Math.log2(scale / fitScale));
    if (selected) {
      const bottom = Math.min(height,events.selectionTop());
      events.indicate(selectionGuide({x:selected.sx,y:selected.sy,view:[0,0,1]},width,bottom,height/2));
    }
    for (const p of visible) {
      // 每份资产至少有一个灰点。放大只改变灰度和点径，坐标与命中不跳变。
      const show = p.lead ? Math.max(close,visibility(layout.levels[p.id],detail)) : close;
      const normal = factor * (p.base + (p.size-p.base)*show);
      const tone = p.dim + (p.bright-p.dim)*show;
      p.r = Math.min(3,p.lit ? normal + p.lit*(Math.max(normal,1.85,overviewRadius(p.degree,factor))-normal) : normal);
      const background = active ? .38*tone : tone;
      p.opacity = p.alpha * (background + p.lit*(1-background));
    }
    ctx.globalAlpha = 1;
    if (!dots?.paint(ctx,visible,width,height)) {
      dots?.destroy();
      dots = null;
      ctx.fillStyle = '#d4d4d4';
      for (const p of visible) {
        ctx.globalAlpha = p.opacity;
        ctx.beginPath();
        ctx.arc(p.sx,p.sy,p.r,0,Math.PI*2);
        ctx.fill();
      }
    }
    if (active?.alpha && visible.includes(active)) {
      ctx.globalAlpha = active.alpha;
      ctx.beginPath();
      ctx.arc(active.sx,active.sy,active.r+4,0,Math.PI*2);
      ctx.lineWidth = 1;
      ctx.strokeStyle = '#B3B3B3';
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    const fading = labels.draw(visible,active,{width,height,scale,fitScale,dt,titlesVisible});
    if (playing || (!held && energy > .001) || fading || addedRelations) schedule();
  }

  function hitNode(x,y) {
    const label = labels.hitNode(x,y);
    if (label && !hidden.has(label.id)) return label;
    let best = null, distance = 8;
    for (const p of visible) {
      if (hidden.has(p.id)) continue;
      const d = Math.hypot(p.sx-x,p.sy-y);
      if (d < distance) { best = p; distance = d; }
    }
    return best;
  }
  function hitEdge(x,y) {
    let best = null, distance = 4;
    const active = held ?? hot ?? selected;
    for (const layer of layers) {
      if (layer.added && relationFade < .12) continue;
      const shown = layerOpacity(layer.start,Math.log2(scale / fitScale)) >= .12;
      for (const edge of layer.edges) {
        const p = nodes[edge.a], q = nodes[edge.b];
        const focus = p === active || q === active;
        if ((!shown && !focus) || edgeStrength(p,q,focus,layer===layers[0]) < .12) continue;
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
    press() {
      if (!model.step) { energy = 0; step = null; }
      touching = true;
    },
    idle() { touching = false; },
    hover(point) { if (point !== hot) { hot = point; schedule(); } },
    move(point,dx,dy) {
      if (point) {
        if (!step && adjacent) step = createDragStep(point,nodes,adjacent,ends);
        held = point;
        point.x += dx / scale;
        point.y += dy / scale;
        if (step) energy = .3;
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
    completeRelations(result) {
      model.partial = false;
      pendingRelations = result;
      schedule();
    },
    setTitles(value) { titlesVisible = value; schedule(); },
    setSuspended(value) {
      if (suspended === value) return;
      suspended = value;
      if (value) { globalThis.cancelAnimationFrame(frame); frame = null; }
      else resize();
    },
    select(id,locate = false) {
      selected = nodes[id] ?? null;
      if (selected && elapsed !== Infinity) playback(false,Infinity);
      if (selected && locate) locatePoint(selected);
      schedule();
    },
    remove(i) { hidden.add(i); if (hot?.id === i) hot = null; schedule(); },
    slider:value => zoom(minZoom * Math.exp(value/100 * Math.log(maxZoom/minZoom))),
    change:factor => zoom(scale * factor),
    toggleGrowth() {
      if (elapsed === Infinity) startGrowth();
      playback(!playing,elapsed === Infinity ? 0 : elapsed);
    },
    destroy() {
      disposed = true;
      if (pendingRelations) applyRelations();
      observer.disconnect();
      unbind();
      dots?.destroy();
      labels.destroy();
      doc.removeEventListener('visibilitychange',schedule);
      if (frame !== null) globalThis.cancelAnimationFrame(frame);
      ctx.clearRect(0,0,width,height);
    },
  };
}

import { createLayout, radius } from './layout.js';
import { nodeEmphasis } from './node-emphasis.js';
import { bindGestures } from './gestures.js';

const minZoom = .045, maxZoom = 3.2;
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
const zoomRatio = Math.log(maxZoom / minZoom);

export function createCanvas(canvas, graph, events, focus = null, camera = null, layout = createLayout(graph, focus)) {
  const { requestAnimationFrame, cancelAnimationFrame, ResizeObserver, setTimeout, clearTimeout } = globalThis;
  const ctx = canvas.getContext('2d');
  let width = 0, height = 0, density = 0, fitScale = 1;
  let scale = 1, cx = 0, cy = 0, fitted = true;
  let selected = null, held = null, hot = null, energy = 0;
  let lastTime = 0, frame = null, labelAlpha = 0;
  let disposed = false, zoomTimer = null;
  const emphasis = nodeEmphasis(layout.nodes.length, layout.edges.length * 2);
  const titles = graph.nodes.map(({ title }) => {
    const chars = Array.from(title);
    return chars.length > 14 ? chars.slice(0, 13).join('') + '…' : title;
  });

  function schedule() {
    if (disposed || !width || !height || frame !== null) return;
    frame = requestAnimationFrame(draw);
  }

  function scaleChanged(showPercent) {
    events.zoom(Math.log(scale / minZoom) / zoomRatio * 100, Math.round(scale * 100), showPercent);
    schedule();
  }

  function bounds() {
    if (!layout.nodes.length) {
      fitScale = 1;
      return { x: 0, y: 0 };
    }
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const p of layout.nodes) {
      left = Math.min(left, p.x);
      right = Math.max(right, p.x);
      top = Math.min(top, p.y);
      bottom = Math.max(bottom, p.y);
    }
    const local = layout.focus !== null;
    fitScale = clamp(Math.min(
      Math.max(1, width - (local ? 122 : 38)) / Math.max(1, right - left),
      Math.max(1, height - (local ? 90 : 38)) / Math.max(1, bottom - top),
    ), minZoom, local || layout.nodes.length < 4 ? 1.45 : maxZoom);
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  }

  function fit() {
    clearZoomTimer();
    const center = bounds();
    cx = center.x;
    cy = center.y;
    scale = fitScale;
    fitted = true;
    scaleChanged(false);
  }

  function resize() {
    if (disposed) return;
    const box = canvas.getBoundingClientRect();
    const nextDensity = Math.min(3, globalThis.devicePixelRatio || 1);
    if (width === box.width && height === box.height && density === nextDensity) return;
    width = box.width;
    height = box.height;
    density = nextDensity;
    if (!width || !height) return;
    canvas.width = Math.round(width * density);
    canvas.height = Math.round(height * density);
    ctx.setTransform(density, 0, 0, density, 0, 0);
    if (fitted) fit();
    else { bounds(); schedule(); }
  }

  function clearZoomTimer() {
    clearTimeout(zoomTimer);
    zoomTimer = null;
  }

  function zoom(next, x = width / 2, y = height / 2) {
    const target = clamp(next, minZoom, maxZoom);
    if (target !== scale) {
      clearZoomTimer();
      zoomTimer = setTimeout(() => {
        zoomTimer = null;
        schedule();
      }, 100);
    }
    cx += (x - width / 2) * (1 / scale - 1 / target);
    cy += (y - height / 2) * (1 / scale - 1 / target);
    scale = target;
    fitted = false;
    scaleChanged(true);
  }

  function draw(time) {
    const dt = clamp(time - lastTime, 1, 34);
    lastTime = time;
    frame = null;
    if (disposed || !width || !height) return;
    if (energy > .001) {
      layout.step(energy, held);
      if (!held) energy *= .94;
    }
    const { nodes, points, edges } = layout;
    ctx.clearRect(0, 0, width, height);
    const active = hot ?? selected;
    for (const p of nodes) {
      p.sx = width / 2 + (p.x - cx) * scale;
      p.sy = height / 2 + (p.y - cy) * scale;
      p.r = radius(p.degree, scale);
      p.lit = p === active;
    }
    for (const highlight of [false, true]) {
      if (highlight && !active) break;
      ctx.beginPath();
      for (const { a, b } of edges) {
        const p = points[a], q = points[b];
        if ((p === active || q === active) !== highlight) continue;
        if (highlight) p.lit = q.lit = true;
        ctx.moveTo(p.sx, p.sy);
        ctx.lineTo(q.sx, q.sy);
      }
      ctx.globalAlpha = active && !highlight ? .32 : 1;
      ctx.lineWidth = highlight ? 1.55 : .85;
      ctx.strokeStyle = highlight ? '#ffb478' : '#777577';
      ctx.stroke();
    }
    for (const p of nodes) {
      ctx.globalAlpha = active && !p.lit ? .38 : 1;
      const bright = p.degree >= emphasis.bright;
      if (bright) {
        const halo = p.r + Math.min(18, 3 * p.r);
        const glow = ctx.createRadialGradient(p.sx, p.sy, p.r, p.sx, p.sy, halo);
        glow.addColorStop(0, '#ff9b464d');
        glow.addColorStop(.42, '#ff853318');
        glow.addColorStop(1, '#ff853300');
        ctx.fillStyle = glow;
        ctx.fillRect(p.sx - halo, p.sy - halo, halo * 2, halo * 2);
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.r + 2, 0, 2 * Math.PI);
        ctx.lineWidth = .65;
        ctx.strokeStyle = '#f4a356ad';
        ctx.stroke();
      }
      ctx.fillStyle = p.degree >= emphasis.warm ? '#f5aa78' : '#b3b3bc';
      if (bright) {
        const core = ctx.createRadialGradient(p.sx, p.sy, 0, p.sx, p.sy, p.r);
        core.addColorStop(0, '#fff7df');
        core.addColorStop(.55, '#ffe6ad');
        core.addColorStop(1, '#ff9b37');
        ctx.fillStyle = core;
      }
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, p.r, 0, 2 * Math.PI);
      ctx.fill();
      if (p === active || p.id === layout.focus) {
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.r + 4, 0, 2 * Math.PI);
        ctx.lineWidth = 1;
        ctx.strokeStyle = '#ffdab5';
        ctx.stroke();
      }
    }
    // 缩放只调透明度，不因相邻文字相交而间歇性丢弃标题。
    const threshold = Math.min(1.3, Math.max(.4, fitScale * 1.15));
    const target = nodes.length <= 16 ? 1 : clamp(Math.log2(scale / threshold), 0, 1);
    const step = dt / 170;
    labelAlpha = Math.abs(target - labelAlpha) <= step ? target : labelAlpha + Math.sign(target - labelAlpha) * step;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'center';
    ctx.lineJoin = 'round';
    const font = nodes.length <= 16 ? 12 : clamp(14 * Math.sqrt(scale / 1.5), 9, 14);
    function label(p) {
      const fontSize = font + (14 - font) * p.weight;
      const y = p.sy + p.r + 5 + 4 * (p.id === layout.focus ? 1 : p.weight);
      if (y < -20 || y > height || p.sx < -24 || p.sx > width + 24) return;
      const edge = clamp(1 - Math.abs(p.sx - clamp(p.sx, 0, width)) / 24, 0, 1);
      const alpha = Math.max(p.weight, labelAlpha * (active && !p.lit ? .5 : 1));
      if (alpha <= 0) return;
      const title = titles[p.id];
      ctx.font = fontSize + 'px -apple-system, "PingFang SC", sans-serif';
      const margin = ctx.measureText(title).width / 2 + 5;
      const x = clamp(p.sx, margin, width - margin);
      ctx.globalAlpha = alpha * edge;
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#17171a';
      ctx.fillStyle = p === active ? '#fff' : '#c4c4c4';
      // 连续缩放时保留标题及选中节点描边，停手后恢复所有描边。
      if (zoomTimer === null || p === active) ctx.strokeText(title, x, y);
      ctx.fillText(title, x, y);
    }
    let fading = false;
    for (const p of nodes) {
      p.weight = clamp((p.weight || 0) + (p === active ? step : -step), 0, 1);
      if (p.weight > 0 && p.weight < 1) fading = true;
      if (p !== active) label(p);
    }
    if (active) label(active);
    ctx.globalAlpha = 1;
    if ((!held && energy > .001) || labelAlpha !== target || fading) schedule();
  }

  function select(id, locate = false) {
    selected = layout.points[id] ?? null;
    if (selected && locate) {
      cx = selected.x;
      cy = selected.y;
      fitted = false;
      zoom(Math.max(scale, 1.1));
    }
    schedule();
  }

  // 重新请求后数组下标可能变化，按真实资产 ID 恢复拖过的位置和视角。
  function snapshot() {
    const positions = new Map(layout.nodes.map(({ id, x, y }) => [graph.nodes[id].assetId, { x, y }]));
    return { cx, cy, scale, fitted, positions, labelAlpha };
  }

  if (camera && graph.nodes.some(node => camera.positions.has(node.assetId))) {
    for (const p of layout.nodes) {
      const position = camera.positions.get(graph.nodes[p.id].assetId);
      if (position) Object.assign(p, position);
    }
    ({ cx, cy, scale, fitted, labelAlpha } = camera);
  }

  const unbind = bindGestures(canvas, {
    get layout() { return layout; },
    get scale() { return scale; },
    hover(point) {
      if (hot === point) return;
      hot = point;
      schedule();
    },
    move(point, dx, dy) {
      if (point) {
        held = point;
        point.x += dx / scale;
        point.y += dy / scale;
        energy = .3;
      } else {
        cx -= dx / scale;
        cy -= dy / scale;
      }
      fitted = false;
      schedule();
    },
    release() { held = hot = null; schedule(); },
    zoom,
    tap: events.tap,
  });
  resize();
  if (!fitted) scaleChanged(false);
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  events.stats({count:layout.nodes.length,links:layout.edges.length});
  return {
    get nodes() { return layout.nodes; },
    fit, select, snapshot, resize,
    destroy() {
      if (disposed) return;
      disposed = true;
      clearZoomTimer();
      observer.disconnect();
      unbind();
      if (frame !== null) cancelAnimationFrame(frame);
      ctx.clearRect(0, 0, width, height);
    },
    slider: value => zoom(minZoom * Math.exp(value / 100 * zoomRatio)),
    change: factor => zoom(scale * factor),
  };
}

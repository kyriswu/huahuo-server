import { createLayout, growthFrame, playbackLabelAlpha, playbackTitles, radius } from './layout.js';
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
  let playing = false, elapsed = Infinity;
  let previewTitles = new Set();
  const span = Math.min(9000, (layout.nodes.length - 1) * 180);
  let counts = growthFrame(layout, elapsed);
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

  function setPlayback(play, time) {
    playing = play;
    elapsed = time;
    counts = growthFrame(layout, elapsed);
    events.play(playing, counts.done);
    events.stats(counts);
    schedule();
  }

  function draw(time) {
    const dt = clamp(time - lastTime, 1, 34);
    lastTime = time;
    frame = null;
    if (disposed || !width || !height) return;
    if (playing) {
      elapsed += dt;
      counts = growthFrame(layout, elapsed);
      events.stats(counts);
      if (counts.done) {
        playing = false;
        events.play(false, true);
      }
    }
    if (energy > .001) {
      layout.step(energy, held);
      if (!held) energy *= .94;
    }
    const { nodes, points, edges } = layout;
    ctx.clearRect(0, 0, width, height);
    const active = hot ?? selected;
    for (const p of nodes) {
      const origin = p.origin ?? p;
      p.sx = width / 2 + (origin.x + (p.x - origin.x) * p.alpha - cx) * scale;
      p.sy = height / 2 + (origin.y + (p.y - origin.y) * p.alpha - cy) * scale;
      p.r = radius(p.visibleDegree, scale);
      p.lit = p === active;
    }
    for (const highlight of [false, true]) {
      if (highlight && !active) break;
      for (const dashed of [false, true]) {
        ctx.beginPath();
        ctx.setLineDash(dashed ? [4, 3] : []);
        for (const { a, b, displayPriority } of edges) {
          if ((displayPriority === 1) !== dashed) continue;
          const p = points[a], q = points[b];
          if (!p.alpha || !q.alpha || (p === active || q === active) !== highlight) continue;
          if (highlight) p.lit = q.lit = true;
          ctx.moveTo(p.sx, p.sy);
          ctx.lineTo(q.sx, q.sy);
        }
        ctx.globalAlpha = active && !highlight ? .32 : 1;
        ctx.lineWidth = highlight ? 2 : dashed ? .86 : 1.05;
        ctx.strokeStyle = dashed ? '#777777' : '#585858';
        ctx.stroke();
      }
    }
    ctx.setLineDash([]);
    ctx.fillStyle = '#B3B3B3';
    for (const p of nodes) {
      if (!p.alpha) continue;
      ctx.globalAlpha = p.alpha * (active && !p.lit ? .38 : 1);
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, p.r, 0, 2 * Math.PI);
      ctx.fill();
      if (p === active || p.id === layout.focus) {
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.r + 4, 0, 2 * Math.PI);
        ctx.lineWidth = 1;
        ctx.strokeStyle = '#B3B3B3';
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
      if (!p.alpha || y < -20 || y > height || p.sx < -24 || p.sx > width + 24) return;
      const edge = clamp(1 - Math.abs(p.sx - clamp(p.sx, 0, width)) / 24, 0, 1);
      const preview = previewTitles.has(p.id) ?
        playbackLabelAlpha(elapsed, span, span * p.rank / Math.max(1, nodes.length - 1)) : 0;
      const alpha = Math.max(p.weight, Math.max(preview, labelAlpha) * (active && !p.lit ? .5 : 1));
      if (alpha <= 0) return;
      const title = titles[p.id];
      ctx.font = fontSize + 'px -apple-system, "PingFang SC", sans-serif';
      const margin = ctx.measureText(title).width / 2 + 5;
      const x = clamp(p.sx, margin, width - margin);
      ctx.globalAlpha = alpha * p.alpha * edge;
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#1d1d1d';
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
    if (playing || (!held && energy > .001) || labelAlpha !== target || fading) schedule();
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
  events.stats(counts);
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
    toggle() {
      // 从搜索定位或放大视图开始回放时，保证最早出现的点在视野内。
      if (counts.done) {
        fit();
        if (layout.nodes.length > 16 && layout.focus === null) {
          previewTitles = playbackTitles(layout.nodes.map(node => node.id), layout.nodes.length,
            id => layout.points[id].degree, width);
        }
      }
      setPlayback(!playing, counts.done ? 0 : elapsed);
    },
    finish() { if (!counts.done) setPlayback(false, Infinity); },
  };
}

// 命中判断与绘制共用屏幕坐标。多指阶段结束后抑制本次手势的点击。
function hitNode(layout, x, y) {
  let best = null, distance = Infinity;
  for (const p of layout.nodes) {
    const d = Math.hypot(p.sx - x, p.sy - y);
    if (d < distance && d < Math.max(8, p.r + 4)) {
      best = p;
      distance = d;
    }
  }
  return best;
}

function hitEdge(layout, x, y) {
  let best = null, distance = 4;
  for (const edge of layout.edges) {
    const p = layout.points[edge.a], q = layout.points[edge.b];
    const dx = q.sx - p.sx, dy = q.sy - p.sy;
    const t = ((x - p.sx) * dx + (y - p.sy) * dy) / (dx * dx + dy * dy);
    if (t <= 0 || t >= 1) continue;
    const d = Math.hypot(p.sx + dx * t - x, p.sy + dy * t - y);
    if (d < distance) {
      best = edge;
      distance = d;
    }
  }
  return best;
}

export function bindGestures(canvas, view) {
  const pointers = new Map();
  let start, node, moved, tap, multi, threshold;
  function coords(event) {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }
  function pair() {
    const [a, b] = pointers.values();
    return {
      x: (a.x + b.x) / 2, y: (a.y + b.y) / 2,
      gap: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    };
  }
  canvas.onpointerdown = event => {
    tap = null;
    if (event.button !== 0) return;
    const p = coords(event);
    canvas.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, p);
    if (pointers.size === 1) {
      view.press?.();
      multi = false;
      threshold = view.dragThreshold?.(event.pointerType) ?? 5;
      start = p;
      node = (view.hitNode ? view.hitNode(p.x,p.y) : hitNode(view.layout,p.x,p.y));
      moved = false;
      view.hover?.(node);
    } else {
      node = null;
      multi = true;
      moved = true;
      view.release?.();
    }
  };
  canvas.onpointermove = event => {
    const p = coords(event);
    const last = pointers.get(event.pointerId);
    if (!last) {
      if (!pointers.size && event.pointerType === 'mouse') view.hover?.((view.hitNode ? view.hitNode(p.x,p.y) : hitNode(view.layout,p.x,p.y)));
      return;
    }
    const before = pointers.size === 2 ? pair() : null;
    pointers.set(event.pointerId, p);
    if (before) {
      const after = pair();
      const target = view.scale * after.gap / before.gap;
      if (view.pinch) view.pinch(before, after, target);
      else {
        view.zoom(target, before.x, before.y);
        view.move(null, after.x - before.x, after.y - before.y);
      }
    } else if (pointers.size === 1 && !(multi && view.pinch)) {
      if (!moved && Math.hypot(p.x - start.x, p.y - start.y) < threshold) return;
      const from = moved ? last : start;
      moved = true;
      view.move(node, p.x - from.x, p.y - from.y);
    }
  };
  function end(event) {
    if (!pointers.delete(event.pointerId)) return;
    if (pointers.size) return;
    view.release?.();
    view.idle?.();
    if (event.type === 'pointerup' && !moved) {
      const edge = node || view.selectEdges === false ? null :
        (view.hitEdge ? view.hitEdge(start.x,start.y) : hitEdge(view.layout,start.x,start.y));
      tap = { node, edge };
    }
  }
  canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = end;
  // 等同一次触摸的 click 落在画布上再开弹层，避免它误点新出现的遮罩。
  canvas.onclick = () => {
    if (tap) view.tap(tap.node, tap.edge);
    tap = null;
  };
  canvas.onpointerleave = () => { if (!pointers.size) view.hover?.(null); };
  function wheel(event) {
    event.preventDefault();
    const { x, y } = coords(event);
    view.zoom(view.scale * Math.exp(-event.deltaY * .002), x, y);
  }
  canvas.addEventListener('wheel', wheel, { passive: false });
  return () => {
    canvas.removeEventListener('wheel', wheel);
    canvas.onpointerdown = canvas.onpointermove = canvas.onpointerleave = null;
    canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = canvas.onclick = null;
    for (const id of pointers.keys()) {
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    }
    pointers.clear();
  };
}

const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

// 平移时让已有标题跟着点走。只给剩余空位补标题，避免相邻点来回抢占同一位置。
export function createFlatLabels(ctx, ids, metadata, onLabels) {
  const rows = new Map();
  let visible = [], boxes = [], timer, lastRequest = '', disposed = false;

  function loadMissing() {
    const missing = visible.filter(id => !metadata.has(id));
    const key = missing.join(',');
    if (key === lastRequest || !onLabels) return;
    lastRequest = key;
    globalThis.clearTimeout(timer);
    if (!missing.length) return;
    // 只请求停稳后的这一批。视图层负责鉴权、请求合并、失败处理以及收到标题后重绘。
    timer = globalThis.setTimeout(() => {
      const wanted = missing.filter(id => !metadata.has(id));
      if (wanted.length) void onLabels(wanted);
    }, 150);
  }

  function draw(points, active, { width, height, scale, fitScale, dt, titlesVisible }) {
    if (disposed) return false;
    const threshold = Math.max(.4, fitScale * 1.15);
    const alpha = titlesVisible ? clamp(Math.log2(scale / threshold), 0, 1) : 0;
    const limit = Math.min(32, Math.max(1, Math.floor(width * height / 12500)));
    const span = Math.max(1, Math.min(144, width - 12));
    const margin = (span + 10) / 2;
    const chosen = [];
    for (const row of rows.values()) row.target = 0;

    function admit(p) {
      if (!p.alpha || p.sx < 0 || p.sx > width || p.sy < 0 || p.sy > height) return;
      const main = p.id === active?.id;
      const x = clamp(p.sx, margin, width - margin);
      const y = p.sy + p.r + 8;
      if (y >= height || chosen.some(b => Math.abs(b.x - x) < span + 8 && Math.abs(b.y - y) < 23)) return;
      const row = rows.get(p.id) ?? { opacity: 0 };
      row.target = main ? 1 : alpha * (active && !p.lit ? .5 : 1);
      row.p = p;
      row.x = x;
      row.y = y;
      chosen.push(row);
      rows.set(p.id, row);
    }

    if (titlesVisible && active) admit(active);
    if (alpha) {
      // 两遍扫描，各自最多检查 32 个屏幕位置，无需对全图排序。
      for (const keep of [true, false]) {
        for (const p of points) {
          if (chosen.length === limit) break;
          if (p.id === active?.id || rows.has(p.id) !== keep) continue;
          admit(p);
        }
      }
    }
    visible = chosen.map(row => ids[row.p.id]);
    loadMissing();
    boxes = [];
    if (!rows.size) return false;

    let fading = false;
    const step = clamp(dt / 170, .001, 1);
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#1d1d1d';
    for (const [id, row] of rows) {
      const asset = metadata.get(ids[id]);
      const target = asset ? row.target : 0;
      row.opacity = Math.abs(row.opacity - target) <= step
        ? target : row.opacity + Math.sign(target - row.opacity) * step;
      if (row.opacity !== target) fading = true;
      if (!row.opacity) {
        if (!row.target) rows.delete(id);
        continue;
      }
      if (!asset) continue;
      const { p } = row;
      const main = id === active?.id;
      const chars = Array.from(asset.title);
      const title = chars.length > 12 ? chars.slice(0, 11).join('') + '…' : asset.title;
      ctx.font = (main ? 14 : 12) + 'px -apple-system, "PingFang SC", sans-serif';
      const half = Math.min(span, ctx.measureText(title).width) / 2;
      const x = clamp(p.sx, half + 5, width - half - 5), y = p.sy + p.r + 8;
      ctx.globalAlpha = row.opacity * p.alpha;
      ctx.fillStyle = main ? '#fff' : '#c4c4c4';
      ctx.strokeText(title, x, y, span);
      ctx.fillText(title, x, y, span);
      if (row.target && ctx.globalAlpha >= .35) {
        boxes.push({ p, x, y, half });
      }
    }
    ctx.restore();
    return fading;
  }

  return {
    draw,
    titleIds: () => visible.slice(),
    hitNode: (x, y) => boxes.find(b => Math.abs(x - b.x) <= b.half + 3 && y >= b.y - 3 && y <= b.y + 17)?.p ?? null,
    destroy() {
      disposed = true;
      globalThis.clearTimeout(timer);
      rows.clear();
      visible = boxes = [];
    },
  };
}

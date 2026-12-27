// 只在屏幕坐标中给可见点留空。连线、文字、点击共用调整后的坐标。
// 物理坐标和缩放分层保持不变。屏幕外多算一圈，平移时边缘的点不会突然跳开。
export function createSpacing(count) {
  const dx = new Float64Array(count), dy = new Float64Array(count);
  const shiftX = new Float64Array(count), shiftY = new Float64Array(count);
  const seen = new Uint32Array(count), next = new Int32Array(count);
  let head = new Int32Array(0), frame = 0;
  const cell = 16;
  return function spread(points, width, height, zoom, pinned, dirty = true) {
    // 标签、按下、高亮和卡片重绘不会改变几何位置。复用本帧排好的位置，
    // 同一个点不能因点击或标题淡入又挪动，临时亮起的邻居不挤走原有点。
    if (!dirty && frame) {
      for (const p of points) {
        if (seen[p.id] !== frame) continue;
        p.sx += shiftX[p.id];
        p.sy += shiftY[p.id];
      }
      return;
    }
    const size = Math.min(1.15, Math.min(width,height)/402) * Math.min(1,zoom);
    const gap = (5.2 + .8 * Math.max(0, Math.min(2,Math.log2(zoom)))) * size;
    const cols = Math.ceil(width / cell) + 10;
    const cells = cols * (Math.ceil(height / cell) + 10);
    if (head.length < cells) head = new Int32Array(cells);
    frame++;
    for (const p of points) {
      const id = p.id;
      const keep = seen[id] !== frame-1 ? 0 : p===pinned ? 1 : .83;
      seen[id] = frame;
      shiftX[id] *= keep;
      shiftY[id] *= keep;
      p.sx += shiftX[id];
      p.sy += shiftY[id];
    }
    // 每一轮同时移动挤在一起的点，避免一侧先动造成偏移。渐显时逐步让出空间。
    for (let iteration=0; iteration<6; iteration++) {
      head.fill(-1,0,cells);
      let worst=0;
      for (let i=0; i<points.length; i++) {
        const p=points[i];
        const col=Math.floor(p.sx / cell)+5, row=Math.floor(p.sy / cell)+5;
        const key=col+cols*row;
        const target=p.r+gap;
        for(let line=key-cols;line<=key+cols;line+=cols) {
          for(let b=line-1;b<=line+1;b++) {
            for(let j=head[b];j>=0;j=next[j]) {
              const q=points[j];
              const x=p.sx-q.sx || .001, y=p.sy-q.sy;
              const min=target+q.r, d2=x*x+y*y;
              if(d2>=min*min) continue;
              const d=Math.sqrt(d2);
              const push=(min-d)*Math.min(p.alpha,q.alpha);
              const f=push*(p===pinned || q===pinned ? .86 : .43)/d;
              worst=Math.max(worst,push);
              dx[i]+=x*f;dy[i]+=y*f;
              dx[j]-=x*f;dy[j]-=y*f;
            }
          }
        }
        next[i]=head[key];head[key]=i;
      }
      for(let i=0; i<points.length; i++) {
        const p=points[i], id=p.id;
        if (p!==pinned) {
          const x=shiftX[id]+dx[i], y=shiftY[id]+dy[i];
          const limit=Math.min(1, 17 / Math.sqrt(x*x+y*y));
          p.sx+=x*limit-shiftX[id];p.sy+=y*limit-shiftY[id];
          shiftX[id]=x*limit;shiftY[id]=y*limit;
        }
        dx[i]=dy[i]=0;
      }
      if(worst<.07) break;
    }
  };
}

// 静置时单独更新透明层，沿用球面最后一次投影，不触发 WebGL 和布局。
function sprite(doc, stops) {
  const image = doc.createElement('canvas');
  image.width = image.height = 64;
  const ctx = image.getContext('2d');
  const gradient = ctx.createRadialGradient(32,32,0,32,32,32);
  for (const [offset,color] of stops) gradient.addColorStop(offset,color);
  ctx.fillStyle = gradient;
  ctx.fillRect(0,0,64,64);
  return image;
}

export function createLights(canvas) {
  const doc = canvas.ownerDocument;
  const layer = doc.createElement('canvas');
  layer.setAttribute('aria-hidden','true');
  layer.style.pointerEvents = 'none';
  const ctx = layer.getContext('2d');
  if (!ctx) return null;
  canvas.after(layer);
  const glow = sprite(doc,[[0,'#fffbdc'],[.045,'#fff7cc'],[.096,'#ffb766'],[.18,'#ff8c3d9e'],[.45,'#ff862e36'],[1,'#ff833100']]);
  const dot = sprite(doc,[[0,'#fffcf6'],[.21,'#fff2e2'],[.36,'#ffd6b487'],[.49,'#ffc18e22'],[1,'#ffb48600']]);
  let lamps = [], timer, start;
  function mark(image, {x,y}, radius, alpha) {
    ctx.globalAlpha = alpha;
    ctx.drawImage(image,x-radius,y-radius,2*radius,2*radius);
  }
  function tick() {
    const now = globalThis.performance.now();
    const t = now/1000;
    const fade = Math.min(1,(now-start)/400);
    ctx.clearRect(0,0,layer.width,layer.height);
    const lanes = Math.min(4,lamps.length);
    for (let i=0; i<lanes; i++) {
      const phase = t/(3.9+i*.79)+.29*i;
      const cycle = Math.floor(phase);
      // 每组轮换自己的节点，避免两个周期同时点亮同一颗星。
      const choices = Math.ceil((lamps.length-i)/lanes);
      const {star,near,gain} = lamps[i+(cycle%choices)*lanes];
      const power = gain*fade*Math.sin(Math.PI*(phase-cycle))**3;
      mark(glow,star,9,power*.17);
      mark(dot,star,3.6,power*.18);
      for (const other of near) mark(dot,other,2.8,power*.075);
    }
    timer = globalThis.setTimeout(tick,48);
  }
  function pause() {
    if (!lamps.length) return;
    globalThis.clearTimeout(timer);
    lamps = [];
    ctx.clearRect(0,0,layer.width,layer.height);
  }
  function resume(drawn,neighbors,width,height,density) {
    if (lamps.length) return;
    for (const star of drawn) {
      if (star.hub || star.id%41 || star.view[2]<=.28 || star.x<10 || star.x>width-10 || star.y<12 || star.y>height-18) continue;
      const near = [];
      for (const other of neighbors(star.id)) {
        if (!other.hub && other.view[2]>0 && Math.hypot(other.x-star.x,other.y-star.y)<29) near.push(other);
        if (near.length===2) break;
      }
      // 延续球体左上方的侧光，暗面的呼吸更轻。
      const gain = 1-.25*Math.max(0,.73*star.px+.684*star.py);
      lamps.push({star,near,gain});
    }
    if (!lamps.length) return;
    const d = Math.min(2,density);
    if (layer.width!==Math.round(width*d) || layer.height!==Math.round(height*d)) {
      layer.width = Math.round(width*d);
      layer.height = Math.round(height*d);
    }
    ctx.setTransform(d,0,0,d,0,0);
    ctx.globalCompositeOperation = 'lighter';
    start = globalThis.performance.now();
    tick();
  }
  return {pause,resume,destroy() { pause(); layer.remove(); }};
}

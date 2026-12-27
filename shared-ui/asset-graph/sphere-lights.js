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

export function createLights(canvas,count,sparse,latest) {
  const strength = 1.60;
  const stride = Math.max(1,Math.floor(count/73));
  const limit = Math.min(4,Math.ceil(count**.25*.56));
  const doc = canvas.ownerDocument;
  const layer = doc.createElement('canvas');
  layer.setAttribute('aria-hidden','true');
  layer.style.pointerEvents = 'none';
  const ctx = layer.getContext('2d');
  if (!ctx) return null;
  canvas.after(layer);
  const glow = sprite(doc,[[0,'#fffbdc'],[.045,'#fff7cc'],[.096,'#ffb766'],[.18,'#ff8c3d9e'],[.45,'#ff862e36'],[1,'#ff833100']]);
  const dot = sprite(doc,[[0,'#fffcf6'],[.21,'#fff2e2'],[.36,'#ffd6b487'],[.49,'#ffc18e22'],[1,'#ffb48600']]);
  // 柔光从点芯连续衰减到透明。只调节光晕，点芯、命中区域和线的端点不动。
  const halo = sprite(doc,[[0,'#fffbe8'],[.13,'#ffdf9a'],[.24,'#ffac56d6'],[.46,'#ff8d3869'],[.72,'#ff7d241e'],[1,'#ff7d2400']]);
  let lamps = [], warm = [], target = null, timer, start;
  let fresh = [], highlightedAt = 0;
  function mark(image, {x,y}, radius, alpha) {
    ctx.globalAlpha = alpha;
    ctx.drawImage(image,x-radius,y-radius,2*radius,2*radius);
  }
  function tick() {
    const now = globalThis.performance.now();
    const t = (now-start)/1000;
    const fade = Math.min(1,(now-start)/400);
    ctx.clearRect(0,0,layer.width,layer.height);
    if (fresh.length) {
      const u = Math.min(1,(now-highlightedAt)/3000);
      const wave = Math.sin(2*Math.PI*u)**2;
      for (const p of fresh) {
        mark(halo,p,12+8*wave,.32*wave);
        mark(dot,p,4.5,.5*wave);
      }
      if (u===1) fresh=[];
    }
    if (target) {
      const wave = Math.sin(Math.PI*t/3.6)**2;
      mark(halo,target,26+24*wave,.43*wave);
    }
    // 全景把两处呼吸留给本来就能看见的暖色节点，其余仍是微小的局部灯光。
    const hubs = Math.min(2,warm.length,limit);
    for (let i=0; i<hubs; i++) {
      const phase = t/(3.9+i*.79)+i*.44;
      const choices = Math.ceil((warm.length-i)/hubs);
      const star = warm[i+(Math.floor(phase)%choices)*hubs];
      const wave = Math.sin(Math.PI*phase)**2;
      mark(halo,star,13+17*wave,.28*wave*fade*strength);
    }
    const lanes = Math.min(limit-hubs,lamps.length);
    for (let i=0; i<lanes; i++) {
      const phase = t/(3.9+(i+hubs)*.79)+.29*(i+hubs);
      const cycle = Math.floor(phase);
      // 每组轮换自己的节点，避免两个周期同时点亮同一颗星。
      const choices = Math.ceil((lamps.length-i)/lanes);
      const {star,near,gain} = lamps[i+(cycle%choices)*lanes];
      const power = gain*fade*Math.sin(Math.PI*(phase-cycle))**3*strength;
      mark(glow,star,10+9*sparse,power*.44);
      mark(dot,star,4.1,power*.50);
      ctx.strokeStyle = '#ffd0a0';
      ctx.lineWidth = .6;
      for (const other of near) {
        ctx.globalAlpha = power*.08;
        ctx.beginPath();
        ctx.moveTo(star.x,star.y);
        ctx.lineTo(other.x,other.y);
        ctx.stroke();
        mark(dot,other,3.1,power*.26);
      }
    }
    if (fresh.length || target || warm.length || lamps.length) timer = globalThis.setTimeout(tick,48);
    else pause();
  }
  function pause() {
    if (timer===undefined) return;
    globalThis.clearTimeout(timer);
    timer = undefined;
    target = null;
    fresh = [];
    warm = [];
    lamps = [];
    ctx.clearRect(0,0,layer.width,layer.height);
  }
  function collect(drawn,neighbors,width,height) {
    for (const star of drawn) {
      if (star.view[2]<=.28 || star.x<10 || star.x>width-10 || star.y<12 || star.y>height-18) continue;
      // 使用原有的第一个暖光周期引导视线，保留真正的关联重要度和微光总数。
      if (star.id===latest && star.view[2]>.48) {
        warm.unshift(star);
        continue;
      }
      if (star.hub) {
        if (star.view[2]>.48) warm.push(star);
        continue;
      }
      if (star.id%stride) continue;
      const near = [];
      for (const other of neighbors(star.id)) {
        if (!other.hub && other.view[2]>0 && Math.hypot(other.x-star.x,other.y-star.y)<29) near.push(other);
        if (near.length===2) break;
      }
      // 延续球体左上方的侧光，暗面的呼吸更轻。
      const gain = 1-.25*Math.max(0,.73*star.px+.684*star.py);
      lamps.push({star,near,gain});
    }
  }
  function resume(drawn,neighbors,width,height,density,selected = null,added = [],ambient = true) {
    if (timer!==undefined && target===selected) return;
    pause();
    target = selected;
    fresh = added;
    highlightedAt = globalThis.performance.now();
    if (!target && ambient) collect(drawn,neighbors,width,height);
    if (!target && !warm.length && !lamps.length && !fresh.length) return;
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

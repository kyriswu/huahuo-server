import { clamp } from './sphere.js';
import { paintLight } from './node-emphasis.js';

// 以留白确定前四条弧的落点。后续点只占空隙，不因翻页或换标题重排。
export function focusPositions(size) {
  if (size === 1) return [[.5,.46]];
  if (size === 2) return [[.37,.58],[.69,.30]];
  if (size === 3) return [[.49,.46],[.76,.25],[.29,.74]];
  const positions = [[.49,.47],[.25,.23],[.80,.36],[.35,.77],[.77,.69]].slice(0,size);
  let seed = 575;
  function random() {
    seed = (Math.imul(1664525,seed)+1013904223) >>> 0;
    return seed / 4294967296;
  }
  while (positions.length < size) {
    let radius = -1, best;
    for (let k = 0; k < 16; k++) {
      const x = .08 + .84*random(), y = .09 + .81*random();
      if (Math.abs(y-.49)<.09 && Math.abs(x-.49)<.24) continue;
      let gap = 1;
      for (const [u,v] of positions) gap = Math.min(gap, (x-u)**2 + 1.6*(y-v)**2);
      if (gap > radius) { best = [x,y]; radius = gap; }
    }
    if (best) positions.push(best);
  }
  return positions;
}

// 同一条采样曲线用于绘制和轻点命中。
export function focusArc(p, q, rank) {
  const dx = q.x-p.x, dy = q.y-p.y;
  const bend = [-.22,-.24,.18,-.2][rank-1] ?? (rank%2 ? -.21 : .16);
  const path = [p.x,p.y];
  for (let i=1;i<=28;i++) {
    const t = i/28, u = 1-t;
    const along = (1.2*u*u + 2.79*u*t + t*t)*t;
    const away = 3*t*u*(1.42*u+.64*t)*bend;
    path.push(p.x+along*dx-away*dy, p.y+along*dy+away*dx);
  }
  return path;
}

export function drawArc(ctx, path, selected, dim) {
  const gradient = ctx.createLinearGradient(path[0],path[1],path[path.length-2],path[path.length-1]);
  gradient.addColorStop(0, '#ffcc88');
  gradient.addColorStop(.23, selected ? '#ffb35eaf' : '#ffbb7575');
  gradient.addColorStop(.54, selected ? '#ffb86a55' : '#ecc59928');
  gradient.addColorStop(.82, selected ? '#ffbb74ca' : '#e8bf9366');
  gradient.addColorStop(1, selected ? '#ffdfac' : '#ffe5bace');
  ctx.strokeStyle = gradient;
  ctx.lineWidth = selected ? 1.35 : 1;
  ctx.globalAlpha = dim ? .24 : 1;
  ctx.beginPath();
  ctx.moveTo(path[0],path[1]);
  for (let i=2;i<path.length;i+=2) ctx.lineTo(path[i],path[i+1]);
  ctx.stroke();
  ctx.globalAlpha = 1;
}

export function drawLight(ctx, point, active, occluded) {
  const {x,y,rank} = point;
  if (!rank || point === active) {
    const r = rank ? 3.7 : 5.3;
    paintLight(ctx,x,y,r,rank ? 15 : 33,.54);
    ctx.fillStyle = '#fff5df';
    ctx.beginPath();
    ctx.arc(x,y,r*.77,0,Math.PI*2);
    ctx.fill();
    return;
  }
  const variation = (rank*13%11)/11;
  const bright = rank<=4 && !active?.rank;
  ctx.globalAlpha = occluded ? .07 : bright ? 1 : (active?.rank ? .14 : .32) + .36*variation;
  ctx.fillStyle = '#ffebd3';
  ctx.beginPath();
  ctx.arc(x,y,bright ? 2.55 : 1+variation,0,Math.PI*2);
  ctx.fill();
  ctx.globalAlpha = 1;
}

// 小尺寸的连续噪声纹理，仅烘焙一次，独立于资产、连线和命中。
let terrain;
export function focusTerrain(doc) {
  if (terrain) return terrain;
  terrain = doc.createElement('canvas');
  const w = terrain.width = 320, h = terrain.height = 384;
  const ctx = terrain.getContext('2d');
  const image = ctx.createImageData(w,h);
  const a = image.data;
  let seed = 3875;
  const random = () => ((seed = (Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
  const field = Float32Array.from({length:16384},random);
  const mix = (a,b,t) => a+(b-a)*t*t*(3-2*t);
  function noise(x,y) {
    const p = x|0, q = y|0, j = q*128+p;
    return mix(mix(field[j],field[j+1],x-p),mix(field[j+128],field[j+129],x-p),y-q);
  }
  for (let i=0,k=0;i<h;i++) for (let j=0;j<w;j++,k+=4) {
    const x=j/w, y=i/h, s=.81-Math.hypot(x-.71,(y-.716)*1.18);
    const f=.5*noise(6*x,6*y)+.3*noise(16*x,18*y)+.14*noise(48*x,55*y)+.06*noise(108*x,123*y);
    const haze=(.30+.65*clamp(48*s+.5,0,1))*(f+.16)**2.9;
    const light=Math.exp(-2.5*x-1.8*y);
    const edge=Math.exp(-Math.abs(s)*11);
    const fade=clamp(Math.min(y*7,(1-y)*5),0,1);
    a[k]=226; a[k+1]=178; a[k+2]=136;
    a[k+3]=fade*Math.min(64,edge*(.36+haze*1.2)*light*130+light*haze*79+haze*13+random()*2);
  }
  ctx.putImageData(image,0,0);
  return terrain;
}

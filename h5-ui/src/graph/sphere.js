// 球面只保存显示坐标。原始布局、缓存、层级和邻接表仍用原来的资产下标。
export const identity = [0, 0, 0, 1];
export const clamp = (v, min, max) => Math.max(min, Math.min(v, max));

// 全图的视觉参数只在数据集变化时计算。裁剪、标签和 LOD 都不改变球体的材质。
export function sphereStyle(count) {
  const n = Math.max(1,count);
  function growth(start, end) {
    const t = clamp(Math.log(n/start)/Math.log(end/start),0,1);
    return t*t*(3-2*t);
  }
  const sparse = 1-growth(12,3000);
  return {
    radiusRatio:.37+.093*growth(3,3000),
    sparse,
    material:Math.min(1,sparse*1.10),
    largePoint:Math.max(0,1-Math.log(n)/Math.log(3000)),
  };
}

// 半径放大一倍时，屏幕单位面积上的点数约为原来的四分之一。
export function crowding(count, zoom) {
  return clamp(Math.log(count/(3000*zoom*zoom))/Math.log(10000/3000),0,1);
}

function unit(values) {
  const length = Math.hypot(...values);
  return values.map(v => v / length);
}

export function compose([x,y,z,w], [a,b,c,d]) {
  return unit([w*a+x*d+y*c-z*b, w*b+y*d+z*a-x*c, w*c+z*d+x*b-y*a, w*d-x*a-y*b-z*c]);
}

export function fromTo([a,b,c], [x,y,z]) {
  const w = 1 + a*x + b*y + c*z;
  // 对跖点没有唯一转轴，取稳定且非零的垂直向量。
  if (w < 1e-8) return unit(Math.abs(a) > .5 ? [-b,a,0,0] : [0,-c,b,0]);
  return unit([b*z-c*y, c*x-a*z, a*y-b*x, w]);
}

export function interpolate(q, target, t) {
  const dot = q.reduce((sum, v, i) => sum + v * target[i], 0);
  const sign = dot < 0 ? -1 : 1;
  const angle = Math.acos(Math.min(1,Math.abs(dot)));
  if (angle < .0001) return unit(q.map((v,i) => v + (sign * target[i] - v) * t));
  const a = Math.sin((1-t)*angle), b = sign*Math.sin(t*angle);
  return unit(q.map((v,i) => a*v + b*target[i]));
}

export function turn(q, dx, dy) {
  const angle = Math.hypot(dx,dy);
  if (!angle) return q;
  const k = Math.sin(angle / 2) / angle;
  return compose([-dy*k,dx*k,0,Math.cos(angle / 2)],q);
}

export function matrix([x,y,z,w]) {
  return [
    1-2*(y*y+z*z), 2*(x*y-z*w), 2*(x*z+y*w),
    2*(x*y+z*w), 1-2*(x*x+z*z), 2*(y*z-x*w),
    2*(x*z-y*w), 2*(y*z+x*w), 1-2*(x*x+y*y),
  ];
}

export function rotate([x,y,z], m, out = []) {
  out[0] = m[0]*x+m[1]*y+m[2]*z;
  out[1] = m[3]*x+m[4]*y+m[5]*z;
  out[2] = m[6]*x+m[7]*y+m[8]*z;
  return out;
}

// 全景把最新资产放在右上暗面，距球心约四成半径。用投影的逆变换
// 补偿每个节点不同的壳层深度。只有主动选择时才将资产转到正中。
export function overviewOrientation(latest, orientation) {
  if (!latest) return orientation;
  const target = surface(.34/latest.shell,-.22/latest.shell);
  return compose(fromTo(rotate(latest.normal,matrix(orientation)),target),orientation);
}

// 正交与等面积投影之间插值，减轻轮廓堆叠。r² = (1-|z|)(1+k|z|)。
// 双指缩放使用其解析逆变换，始终把指尖中点下的球面位置留在中点。
export const lensCurve = .98;
const k = lensCurve;
export function lens(z) {
  const depth = Math.abs(z);
  return Math.sqrt((1 + k * depth) / (1 + depth));
}

export function surface(x, y) {
  const r2 = x*x + y*y;
  if (r2 > 1) return unit([x,y,0]);
  const z = (Math.sqrt((1-k)**2 + 4*k*(1-r2)) - (1-k)) / (2*k);
  const factor = lens(z);
  return [x/factor, y/factor, z];
}

function grain(id) {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
  return ((hash ^ (hash >>> 15)) >>> 0) / 4294967296;
}

export function sphereLayout({ ids, moves, degrees }, { xy, display, offsets }, threshold) {
  const positions = display ?? xy;
  const n = ids.length;
  let cx = 0, cy = 0, radius = 1;
  if (!display) {
    for (let i = 0; i < n; i++) {
      cx += positions[2*i] / n;
      cy += positions[2*i+1] / n;
    }
  }
  // 小图的平面布局会把很多点排在同一圈，直接投影会挤在背面的极点。
  // 保留角度与远近顺序，按累计面积分配球面纬度。大图已有 worker 的等面积显示坐标。
  const ranks = display ? null : new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const distance = Math.hypot(positions[2*i]-cx, positions[2*i+1]-cy);
    radius = Math.max(radius, distance);
    if (ranks) ranks[i] = distance;
  }
  if (ranks) {
    const order = Array.from(ranks.keys()).sort((a,b) => ranks[a]-ranks[b]);
    order.forEach((id,rank) => { ranks[id] = (rank+.5)/n; });
  }
  const stars = [], candidates = [];
  // 两三个点时避免将另一份资产推到正背面，数量增加后迅速恢复整球。
  const discScale = 1-Math.min(.68,2.6/(n*n));
  for (let i = 0; i < n; i++) {
    const move = moves?.get(i);
    const x = ((move?.[0] ?? positions[2*i]) - cx) / radius;
    const y = ((move?.[1] ?? positions[2*i+1]) - cy) / radius;
    const r = Math.hypot(x,y);
    const disc = ranks && r && !move ? Math.sqrt(.9*ranks[i]+.1*r*r) : r;
    const d = Math.min(.9995,disc*discScale);
    const factor = r ? 2*d*Math.sqrt(1-d*d) / r : 0;
    const degree = degrees?.[i] ?? offsets[i+1]-offsets[i];
    const seed = grain(ids[i]);
    // 同一深度也有细小的亮点与较柔的暗点。每份资产的明度和尺寸独立且稳定。
    const exposure = (seed * 1031.73) % 1;
    // 细微的径向起伏产生前后遮叠。关联丰富的点更接近外层。
    const shell = 1 - .082 * (1-exposure)**2 * 3 / (3+degree);
    const star = { id:i, normal:[x*factor,y*factor,1-2*d*d], degree, grain:seed, exposure, shell, hub:false };
    stars.push(star);
    if (degree > 0 && degree >= threshold) candidates.push(star);
  }
  // 只限制强光的覆盖范围。按球面弦距留白，旋转时同一颗星不会忽明忽暗。
  candidates.sort((a,b) => b.degree-a.degree || b.grain-a.grain);
  const lights = [];
  const limit = Math.min(18,Math.ceil(Math.sqrt(n)*.28));
  // 少量资产时保留原来的亮芯数量。另选几处真实的关联密集区域，只给地表一点余光。
  const regions = Math.min(18,limit+4);
  const proximity = n > 3000 ? .925 : .81;
  for (const star of candidates) {
    if (lights.length === regions) break;
    const [x,y,z] = star.normal;
    if (lights.some(([u,v,w]) => x*u+y*v+z*w > proximity)) continue;
    star.hub = lights.length < limit;
    star.island = star.hub ? 1 : .73;
    lights.push(star.normal);
  }
  return { stars, radius };
}

// 沿单位球上的短弧分段，点与线共用投影。近正面的大圆弧投影近似直线，
// 给重点弧线加少量侧向弯曲。偏移在两个端点严格归零。
export function arcPath(a, b, radius, bend, from = 1, to = 1) {
  const [ax,ay,az] = a, [bx,by,bz] = b;
  const angle = Math.acos(clamp(ax*bx+ay*by+az*bz,-1,1));
  const steps = clamp(Math.ceil(angle * Math.sqrt(radius) * (bend ? 1.8 : .7)), 3, 64);
  const path = [];
  const sin = Math.sin(angle);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = sin > .00001 ? Math.sin((1-t)*angle)/sin : 1-t;
    const v = sin > .00001 ? Math.sin(t*angle)/sin : t;
    const shift = 4*t*(1-t)*bend;
    const x = ax*u + bx*v - (by-ay)*shift;
    const y = ay*u + by*v + (bx-ax)*shift;
    const z = az*u + bz*v;
    const length = Math.sqrt(x*x + y*y + z*z) || 1;
    const scale = radius * (from+(to-from)*t) * lens(z/length) / length;
    path.push(x*scale, y*scale);
  }
  return path;
}

export function pathDistance(path, x, y) {
  let best = Infinity;
  for (let i = 2; i < path.length; i += 2) {
    const px = path[i-2], py = path[i-1];
    const dx = path[i]-px, dy = path[i+1]-py;
    const t = clamp(((x-px)*dx+(y-py)*dy)/(dx*dx+dy*dy || 1),0,1);
    const d = (px+dx*t-x)**2+(py+dy*t-y)**2;
    if (d < best) best = d;
  }
  return Math.sqrt(best);
}

// 体纹理依次保存细节、真实节点密度和高关联节点周围的暖光。
// 在球体自身坐标系采样，无经度接缝，也不会在旋转时跟着屏幕滑动。
export function surfaceField(stars, size) {
  const volume = new Float32Array(size**3);
  const texels = new Uint8Array(size**3*3);
  const span = size/2-2;
  for (const {normal, degree, island} of stars) {
    const x = span*normal[0]+size/2-.5;
    const y = span*normal[1]+size/2-.5;
    const z = span*normal[2]+size/2-.5;
    // 只为原有的重点资产烘焙柔光，交叠时取更亮的一处，不随帧数重复计算。
    if (island) {
      const reach = span*.38;
      for (let k=Math.max(0,Math.ceil(z-reach)); k<=Math.min(size-1,z+reach); k++) {
        for (let j=Math.max(0,Math.ceil(y-reach)); j<=Math.min(size-1,y+reach); j++) {
          for (let i=Math.max(0,Math.ceil(x-reach)); i<=Math.min(size-1,x+reach); i++) {
            const d = ((x-i)**2+(y-j)**2+(z-k)**2)/(reach*reach);
            const index = (i+size*(j+k*size))*3+2;
            texels[index] = Math.max(texels[index],255*island*Math.max(0,1-d)**5);
          }
        }
      }
    }
    const weight = 1 + 2*degree/(degree+5);
    for (let k = Math.round(z)-1; k <= Math.round(z)+1; k++) {
      for (let j = Math.round(y)-1; j <= Math.round(y)+1; j++) {
        for (let i = Math.round(x)-1; i <= Math.round(x)+1; i++) {
          const d = (x-i)**2 + (y-j)**2 + (z-k)**2;
          volume[i+size*(j+k*size)] += weight*Math.max(0,1-d/3)**2;
        }
      }
    }
  }
  let state = 194;
  const scale = 4*Math.PI*span*span / (4.5*stars.length);
  for (let i = 0; i < volume.length; i++) {
    state = (Math.imul(1664525,state)+1013904223) >>> 0;
    texels[3*i] = state >>> 24;
    texels[3*i+1] = 255*(1-Math.exp(-volume[i]*scale));
  }
  return texels;
}

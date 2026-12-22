import { paintLight } from './node-emphasis.js';
import { arcPath, clamp, lens, matrix, rotate } from './sphere.js';
import { enlarge } from './sphere-motion.js';

// 从当前正面区域选最多三个标题，点位与实体资产一致。
export function revealPoints(points, { width, centerY, bottom, radius }, opacity) {
  const spread = Math.min(width * .39, centerY * .76, radius * .84);
  const available = points.filter(p => p.view[2] > .08 && p.x >= 12 && p.x <= width-12 &&
    p.y >= 26 && p.y <= bottom-32 && opacity(p.id) > .22);
  const chosen = [];
  for (const [dx,dy] of [[-.38,-.63],[.47,.04],[-.22,.68]]) {
    const x = width/2 + dx*spread, y = centerY + dy*spread;
    let best, distance = Infinity;
    for (const p of available) {
      if (chosen.some(q => Math.abs(q.y-p.y)<42 && Math.abs(q.x-p.x)<Math.min(135,width*.42))) continue;
      const score = (p.x-x)**2 + (p.y-y)**2 - (p.hub ? 110 : 0);
      if (score < distance) { best = p; distance = score; }
    }
    if (best) chosen.push(best);
  }
  return chosen.map(p => p.id);
}

// 顺序由创建时间和资产 ID 决定，包括没有关联的资产。
export function nextBrowsePosition(order, position, hidden) {
  for (let i=1; i<=order.length; i++) {
    const next = (position-i+order.length)%order.length;
    if (!hidden.has(order[next])) return next;
  }
  return -1;
}

const dot = (a,b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];

export function browseFlight(start, a, b, { width, base, centerY, bottom }) {
  // 保持当前资产靠近球心，跨越远端时才将镜头居中到两个点之间。
  const share = b && dot(a.normal,b.normal)<.15 ? .5 : .26;
  const midpoint = b ? a.normal.map((v,i) => (1-share)*v+share*b.normal[i]) : a.normal;
  const length = Math.hypot(...midpoint);
  const normal = length > 1e-6 ? midpoint.map(v => v/length) : a.normal;
  const first = enlarge(start,normal,1.08);
  const rotation = matrix(first.end.orientation);
  let scale = 1.08;
  for (const p of b ? [a,b] : [a]) {
    const [x,y,z] = rotate(p.normal,rotation);
    const r = base*p.shell*lens(z);
    scale = Math.min(scale,(width/2-24)/Math.max(.01,Math.abs(x)*r),
      (y<0 ? centerY-32 : bottom-centerY-40)/Math.max(.01,Math.abs(y)*r));
  }
  const flight = enlarge(start,normal,clamp(scale,.6,1.08));
  const end = { ...flight.end, weight:.68 };
  return {
    duration:640, end,
    at(t) {
      const v = t*t*(3-2*t);
      return { ...flight.at(t), weight:start.weight+(.68-start.weight)*v };
    },
  };
}

function screenPoint(star, rotation, flight, { width, base, centerY }) {
  const [x,y,z] = rotate(star.normal,rotation);
  const r = base*flight.end.scale*lens(z)*star.shell;
  return {x:width/2+x*r,y:centerY+y*r,z};
}

// 只访问当前资产的邻接表。第一条按真实边的展示档位选择，第二条必须有独立的画面空间。
export function browsePlan(start, center, {ends,priorities}, {offsets,links}, stars, hidden, bounds) {
  const origin = stars[center], candidates = [];
  const inFrame = p => p.z>.075 && p.x>=20 && p.x<=bounds.width-20 && p.y>=24 && p.y<=bounds.bottom-24;
  for (let i=offsets[center]; i<offsets[center+1]; i++) {
    const edge=links[i], a=ends[edge*2], b=ends[edge*2+1], id=a===center?b:a;
    if (hidden.has(id)) continue;
    const angle=dot(origin.normal,stars[id].normal);
    if (angle<-.985 || angle>.982) continue;
    candidates.push({id,edge,angle});
  }
  candidates.sort((a,b)=>priorities[b.edge]-priorities[a.edge] ||
    Math.abs(a.angle-.45)-Math.abs(b.angle-.45) || a.id-b.id);
  for (const first of candidates.slice(0,20)) {
    const flight=browseFlight(start,origin,stars[first.id],bounds);
    const rotation=matrix(flight.end.orientation);
    const project=id=>screenPoint(stars[id],rotation,flight,bounds);
    const p=project(center), q=project(first.id);
    const dx=q.x-p.x, dy=q.y-p.y, distance=Math.hypot(dx,dy);
    if (!inFrame(p) || !inFrame(q) || distance<44) continue;
    const secondary=candidates.find(candidate=>{
      if (candidate.id===first.id) return false;
      const r=project(candidate.id), x=r.x-p.x, y=r.y-p.y, length=Math.hypot(x,y);
      return inFrame(r) && length>=54 && Math.hypot(r.x-q.x,r.y-q.y)>=70 &&
        (x*dx+y*dy)/(length*distance)<.55;
    });
    return {flight,neighbors:secondary?[first,secondary]:[first]};
  }
  return {flight:browseFlight(start,origin,null,bounds),neighbors:[]};
}

function marker(ctx, p, alpha, size) {
  if (alpha <= 0) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  paintLight(ctx,p.x,p.y,size,size*2.5,.40);
  ctx.restore();
}

// 一条实际关联沿球面依次点亮。中间透明度低于两端，保持现有实线的轻盈感。
export function paintBrowseLink(ctx, a, b, { width, centerY, radius }, t, strength=1) {
  const u = clamp((t-.10)/.68,0,1);
  const progress = strength<1 ? 1 : u*u*(3-2*u);
  const opacity = strength<1 ? strength*u : strength;
  if (a.view[2]>.018 && b.view[2]>.018 && progress>0) {
    const path = arcPath(a.view,b.view,radius,-.20,a.shell,b.shell);
    const end = progress*(path.length/2-1);
    const k = Math.floor(end)*2, f = end%1;
    const x = path[k]+((path[k+2]??path[k])-path[k])*f;
    const y = path[k+1]+((path[k+3]??path[k+1])-path[k+1])*f;
    ctx.save();
    ctx.translate(width/2,centerY);
    const gradient = ctx.createLinearGradient(path[0],path[1],path[path.length-2],path[path.length-1]);
    gradient.addColorStop(0,'#ffd298');
    gradient.addColorStop(.5,'#dc9d5d65');
    gradient.addColorStop(1,'#ffda9f');
    ctx.strokeStyle=gradient;
    ctx.lineWidth=1.05;
    ctx.globalAlpha=opacity;
    ctx.beginPath();
    ctx.moveTo(path[0],path[1]);
    for (let j=1; j<=Math.floor(end); j++) ctx.lineTo(path[j*2],path[j*2+1]);
    ctx.lineTo(x,y);
    ctx.stroke();
    if (progress<1) marker(ctx,{x,y},.86,1.6);
    ctx.restore();
  }
  const alpha = strength<1 ? u : clamp((t-.68)/.25,0,1);
  if (b.view[2]>.018) marker(ctx,b,alpha*strength,2.3);
  return alpha;
}

export function paintBrowseCenter(ctx, p, t) {
  if (p.view[2]>.018) marker(ctx,p,clamp(t/.14,0,1),3.3);
}

const titleFont = '500 13px -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif';
const dateFont = '10px -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif';
const dateFormat = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});

// 标题与普通球面标签共用命中框，手指从文字起步也能旋转和缩放。
export function paintExploreLabels(ctx, entries, { width, bottom, browse }, paint = true) {
  const boxes=[];
  ctx.save();
  ctx.textAlign='center';
  ctx.textBaseline='top';
  for (const {p,asset,alpha,primary} of entries) {
    if (alpha<=0 || !asset || p.view[2]<=.018 || p.x<5 || p.x>width-5 || p.y<4 || p.y>bottom-12) continue;
    ctx.font=titleFont;
    const chars=Array.from(asset.title);
    const limit=Math.min(width*.48,184)-12;
    const length=chars.length;
    if (chars.length>24) chars.length=24;
    let name=chars.join('')+(chars.length<length?'…':'');
    while (chars.length && ctx.measureText(name).width>limit) {
      chars.pop();
      name=chars.join('')+'…';
    }
    const time=browse && primary ? Date.parse(asset.createdAt) : NaN;
    const date=Number.isFinite(time) ? dateFormat.format(time).replaceAll('/','.') : '';
    let w=ctx.measureText(name).width;
    if (date) { ctx.font=dateFont; w=Math.max(w,ctx.measureText(date).width); }
    const span=w+14, h=date?35:22;
    const x=clamp(p.x,span/2+5,width-span/2-5);
    const collision=y=>boxes.some(b=>x-span/2<b.r && x+span/2>b.l && y<b.b+3 && y+h>b.t-3);
    let y=p.y+9;
    if (y+h>bottom-3 || collision(y)) y=p.y-h-8;
    y=clamp(y,4,bottom-h-3);
    if (collision(y)) continue;
    const box={ id:p.id,l:x-span/2,r:x+span/2,t:y,b:y+h };
    if (alpha>.25) boxes.push(box);
    if (!paint) continue;
    ctx.globalAlpha=alpha;
    if (!browse) marker(ctx,p,.78*alpha,1.9);
    const background=ctx.createLinearGradient(box.l,y,box.r,y);
    background.addColorStop(0,'#10101508');
    background.addColorStop(.16,'#111116d9');
    background.addColorStop(.84,'#121216de');
    background.addColorStop(1,'#11111508');
    ctx.fillStyle=background;
    ctx.fillRect(box.l,y,span,h);
    if (date) {
      ctx.fillStyle='#d4b28b';
      ctx.font=dateFont;
      ctx.fillText(date,x,y+3);
    }
    ctx.fillStyle=primary?'#fff2df':'#f7e7d1';
    ctx.font=titleFont;
    ctx.fillText(name,x,y+(date?16:3));
  }
  ctx.restore();
  return boxes;
}

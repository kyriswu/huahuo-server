import { linkStrength, overviewCenterStrength } from './layout-core.js';

// 与平面小图使用相同的种子、回拉范围、初始能量和降温曲线。
// 在 Worker 中独立排布，保留末帧速度供拖动接续，不读写球面的坐标。
export function settlePlane(count, ends, degrees, priorities) {
  const extent = 49 * Math.sqrt(count);
  let seed = 35;
  function random() {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  const nodes = Array.from({length: count}, (_,id) => {
    const angle = random() * 2 * Math.PI;
    const r = extent * Math.sqrt(random());
    return { id, x:r*Math.cos(angle), y:r*Math.sin(angle), vx:0, vy:0, degree:0 };
  });
  for (const id of ends) nodes[id].degree++;
  for (const p of nodes) {
    p.degree = Math.max(p.degree, degrees?.[p.id] ?? 0);
    p.limit = p.degree ? extent : extent * (.58 + .51 * random());
    p.pull = p.degree ? overviewCenterStrength(p.degree) : .039 + .016 * random();
  }
  const step = createPlaneStep(nodes, ends, priorities);
  for (let i=0; i<180; i++) step(Math.pow(.001, i/180));
  return nodes;
}

// 2D force solver. Preserve the archived spring order and damping. Only the
// inverse-distance field from distant cells uses a multipole approximation.
function grid(side, n) {
  const capacity = side*side;
  const mass = new Int32Array(capacity);
  const array = () => new Float64Array(capacity);
  const cx=array(), cy=array(), mxx=array(), mxy=array();
  const fx=array(), fy=array(), gx=array(), gy=array(), hx=array(), hy=array();
  const jx=array(), jy=array(), dxx=array(), dxy=array();
  const cell = new Int32Array(n);
  const pairs = [];
  // Each pair belongs to one level: separate cells with adjacent parents.
  for (let a=0; a<capacity; a++) {
    const i=a%side, j=a/side|0;
    for (let v=j; v<=Math.min(side-1,(j&~1)+3); v++) {
      for (let u=Math.max(0,(i&~1)-2); u<=Math.min(side-1,(i&~1)+3); u++) {
        const b=u+v*side;
        if (b>a && (Math.abs(i-u)>1 || v-j>1)) pairs.push(a,b);
      }
    }
  }
  return {side,cell,mass,cx,cy,mxx,mxy,fx,fy,gx,gy,hx,hy,jx,jy,dxx,dxy,pairs:Int32Array.from(pairs)};
}

function farField(g, x, y, vx, vy, size, charge) {
  const {side,cell,mass,cx,cy,mxx,mxy,fx,fy,gx,gy,hx,hy,jx,jy,dxx,dxy,pairs}=g;
  mass.fill(0);
  cx.fill(0);cy.fill(0);mxx.fill(0);mxy.fill(0);
  fx.fill(0);fy.fill(0);gx.fill(0);gy.fill(0);hx.fill(0);hy.fill(0);
  jx.fill(0); jy.fill(0); dxx.fill(0); dxy.fill(0);
  const inv = side / size, center = side/2;
  for (let i=0; i<x.length; i++) {
    const a = ((x[i]*inv+center)|0)+side*((y[i]*inv+center)|0);
    cell[i]=a;
    mass[a]++;
    cx[a]+=x[i];cy[a]+=y[i];
  }
  for (let a=0; a<mass.length; a++) {
    if (!mass[a]) continue;
    cx[a]/=mass[a];cy[a]/=mass[a];
  }
  for (let i=0; i<x.length; i++) {
    const a=cell[i], dx=x[i]-cx[a], dy=y[i]-cy[a];
    const x2=dx*dx-dy*dy, y2=-2*dx*dy;
    mxx[a]+=x2; mxy[a]+=y2;
    const x3=x2*dx+y2*dy,y3=y2*dx-x2*dy;
    dxx[a]+=x3; dxy[a]+=y3;
  }
  // For R = centre A - centre B, t = R / |R|^2. Expand the 2D field
  // through order 3; mxx + i*mxy is the conjugate second moment.
  for (let k=0; k<pairs.length; k+=2) {
    const a=pairs[k], b=pairs[k+1], countA=mass[a], countB=mass[b];
    if (!countA || !countB) continue;
    const dx=cx[a]-cx[b], dy=cy[a]-cy[b], r=1/(dx*dx+dy*dy);
    const tx=dx*r, ty=dy*r;
    const ux=tx*tx-ty*ty, uy=2*tx*ty;
    const wx=ux*tx-uy*ty, wy=ux*ty+uy*tx;
    fx[a]+=countB*tx+wx*mxx[b]-wy*mxy[b];
    fy[a]+=countB*ty+wy*mxx[b]+wx*mxy[b];
    fx[b]-=countA*tx+wx*mxx[a]-wy*mxy[a];
    fy[b]-=countA*ty+wy*mxx[a]+wx*mxy[a];
    gx[a]-=countB*ux; gy[a]-=countB*uy;
    gx[b]-=countA*ux; gy[b]-=countA*uy;
    hx[a]+=countB*wx; hy[a]+=countB*wy;
    hx[b]-=countA*wx; hy[b]-=countA*wy;
    const t3x=wx*tx-wy*ty, t3y=wx*ty+wy*tx;
    fx[a]+=(t3x*dxx[b]-t3y*dxy[b]); fy[a]+=(t3y*dxx[b]+t3x*dxy[b]);
    fx[b]+=(t3x*dxx[a]-t3y*dxy[a]); fy[b]+=(t3y*dxx[a]+t3x*dxy[a]);
    gx[a]-=3*(t3x*mxx[b]-t3y*mxy[b]); gy[a]-=3*(t3y*mxx[b]+t3x*mxy[b]);
    gx[b]-=3*(t3x*mxx[a]-t3y*mxy[a]); gy[b]-=3*(t3y*mxx[a]+t3x*mxy[a]);
    jx[a]-=(t3x*countB); jy[a]-=(t3y*countB);
    jx[b]-=(t3x*countA); jy[b]-=(t3y*countA);
  }
  for (let i=0; i<x.length; i++) {
    const a=cell[i], dx=x[i]-cx[a], dy=y[i]-cy[a];
    const a2x=hx[a]+jx[a]*dx+jy[a]*dy, a2y=hy[a]+jy[a]*dx-jx[a]*dy;
    const a1x=gx[a]+a2x*dx+a2y*dy, a1y=gy[a]+a2y*dx-a2x*dy;
    vx[i]+=charge*(fx[a]+a1x*dx+a1y*dy);
    vy[i]+=charge*(fy[a]+a1y*dx-a1x*dy);
  }
}

// In the finest grid each cell is at least 62 units wide. All collisions
// therefore use the original pairwise equation, including cell boundaries.
function nearField(g, head, next, x, y, vx, vy, charge) {
  const {cell,side}=g;
  head.fill(-1);
  for (let j=0; j<x.length; j++) {
    const a=cell[j], col=a%side, min=col===0?0:-1, max=col===side-1?0:1;
    let fx=0, fy=0;
    for (let c=a<side?a:a-side; c<=a+side && c<head.length; c+=side) {
      for (let b=c+min; b<=c+max; b++) {
        for (let i=head[b]; i>=0; i=next[i]) {
          const dx=x[j]-x[i] || .001, dy=y[j]-y[i], d2=dx*dx+dy*dy;
          let f=charge/d2;
          if (d2<62*62) {
            const gap=Math.sqrt(d2);
            f=(charge/Math.max(30,gap)+.22*(62-gap))/gap;
          }
          vx[i]-=dx*f; vy[i]-=dy*f;
          fx+=dx*f; fy+=dy*f;
        }
      }
    }
    vx[j]+=fx;vy[j]+=fy;
    next[j]=head[a];head[a]=j;
  }
}

export function createPlaneStep(nodes, ends, priorities) {
  const n=nodes.length, extent=49*Math.sqrt(n);
  const side=Math.min(128,2**Math.max(2,Math.ceil(Math.log2(Math.sqrt(n)/2))));
  const levels=[];
  for(let m=side; m>=4; m/=2) levels.push(grid(m,n));
  const head=new Int32Array(side*side), next=new Int32Array(n);
  const x=new Float64Array(n), y=new Float64Array(n);
  const vx=Float64Array.from(nodes,p=>p.vx??0), vy=Float64Array.from(nodes,p=>p.vy??0);
  const strength=new Float64Array(ends.length/2), share=new Float64Array(ends.length/2);
  for(let j=0; j<strength.length; j++) {
    const a=nodes[ends[j*2]].degree, b=nodes[ends[j*2+1]].degree;
    const d=Math.min(a,b);
    strength[j]=(d>3 ? .9 : .33)*linkStrength(priorities?.[j])/d;
    share[j]=b/(a+b);
  }
  return function step(energy, held) {
    let radius=extent;
    for(let i=0; i<n; i++){
      const p=nodes[i];
      x[i]=p.x;y[i]=p.y;
      radius=Math.max(radius,Math.abs(p.x)+1,Math.abs(p.y)+1);
      const length=Math.sqrt(p.x*p.x+p.y*p.y);
      const extra=length>p.limit ? (p.degree ? .06 : .28)*(1-p.limit/length) : 0;
      const factor=(p.pull+extra)*energy;
      vx[i]-=p.x*factor;vy[i]-=p.y*factor;
    }
    for(let e=0;e<strength.length;e++){
      const a=ends[e*2],b=ends[e*2+1];
      const dx=x[b]+vx[b]-x[a]-vx[a],dy=y[b]+vy[b]-y[a]-vy[a];
      const length=Math.max(.01,Math.sqrt(dx*dx+dy*dy));
      const f=strength[e]*energy*(length-225)/length, s=share[e];
      vx[a]+=dx*f*s; vy[a]+=dy*f*s;
      vx[b]-=dx*f*(1-s); vy[b]-=dy*f*(1-s);
    }
    const size=Math.max(62*side,2*radius);
    for(const level of levels) farField(level,x,y,vx,vy,size,190*energy);
    nearField(levels[0],head,next,x,y,vx,vy,190*energy);
    for(let i=0;i<n;i++){
      const p=nodes[i];
      if (p===held) vx[i]=vy[i]=0;
      else {
        p.x+=(vx[i]*=.62);
        p.y+=(vy[i]*=.62);
      }
      p.vx=vx[i]; p.vy=vy[i];
    }
  };
}

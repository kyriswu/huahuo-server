import { clamp, crowding } from './sphere.js';
import { paintLight } from './node-emphasis.js';

// 在没有 WebGL 2 的 WebView 中只替换绘制方式。投影、深度、命中、曲线和相机仍共用。
export function createCanvasSky(ctx, { motion = false } = {}) {
  const doc = ctx.canvas.ownerDocument;
  function dotSprite(warm) {
    const dot = doc.createElement('canvas');
    dot.width = dot.height = 32;
    const brush = dot.getContext('2d');
    const glow = brush.createRadialGradient(16,16,0,16,16,16);
    glow.addColorStop(0, warm ? '#fff0d9' : '#fff9ee');
    glow.addColorStop(.42, warm ? '#f4c8ab' : '#ffedda');
    glow.addColorStop(.61,'#ffdfc437');
    glow.addColorStop(1,'#ffe2bb00');
    brush.fillStyle = glow;
    brush.fillRect(0,0,32,32);
    return dot;
  }
  const dot = dotSprite(false);
  const warmDot = motion ? dotSprite(true) : dot;
  let backdrop;
  const lights = [[5.4,37,.68],[2.25,10,.48],[2.7,14,.48]];
  const lightSprites = motion ? lights.map(([core,reach,intensity]) => {
    const image = doc.createElement('canvas');
    const size = core+reach;
    image.width = image.height = Math.ceil(4*size);
    const brush = image.getContext('2d');
    brush.scale(image.width/(2*size),image.height/(2*size));
    paintLight(brush,size,size,core,reach,intensity);
    return image;
  }) : null;

  function draw(points,length,{width,height,centerY,radius,style,dense,focus,zoom,count = 1}) {
    ctx.save();
    if (motion) {
      ctx.fillStyle = '#090a10';
      ctx.fillRect(0,0,width,height);
    }
    // 静止与低性能运动档共用同一弧光底图，避免手势期间重新出现实体球面。
    backdrop ??= arcBackdrop(doc,style.arcStrength);
    ctx.globalAlpha = (1-.56*focus)*Math.max(.30,1-.46*Math.max(0,zoom-1));
    const extent = 1.4*radius;
    ctx.drawImage(backdrop,width/2-extent,centerY-extent,2*extent,2*extent);
    if (motion) ctx.globalCompositeOperation = 'lighter';
    const near = clamp((zoom-1)/2.75,0,1);
    const sparse = style.sparse*(1-near);
    const scale = .95-.23*dense;
    const growth = Math.sqrt(zoom);
    const open = style.arcPointBlend*(1-near)*(1-focus);
    const excess = crowding(count,zoom,10000,50000);
    for (let i=0;i<length*8;i+=8) {
      const u=points[i], v=points[i+1], z=points[i+2], grain=points[i+3];
      const degree=points[i+4], kind=points[i+6], exposure=points[i+7];
      const x=width/2+radius*u, y=centerY+radius*v;
      const active = kind>=2 && z>0;
      const warm = kind===1 ? z>.32 : kind===-1 && z>.48;
      if (active || warm) {
        const index = kind===3 ? 0 : active ? 1 : 2;
        const [core,reach,intensity] = lights[index];
        ctx.globalAlpha = active ? .32+.68*focus : 1-.75*focus;
        if (motion) {
          const size = core+reach;
          ctx.drawImage(lightSprites[index],x-size,y-size,2*size,2*size);
        } else paintLight(ctx,x,y,core,reach,intensity);
        continue;
      }
      const front = clamp((z+.19)*4,0,1);
      const sun = clamp(-.67*u-.74*v,0,1);
      const light = clamp(.13+.61*z+.67*sun,0,1);
      const limb = clamp(1-(z+.08)*2.4,0,1);
      const distance = .1+.21*exposure;
      const brightness = .6+.5*exposure+.12*degree;
      const power = distance*(1-front)+brightness*front*(.33+.67*light);
      ctx.globalAlpha = Math.min(1,power+.14*sparse)*(1-focus*(.62+.17*near))*(1-dense*(.12+.59*limb));
      if (kind===0) ctx.globalAlpha *= 1-excess*(.13+.58*clamp((Math.hypot(u,v)-.72)/.30,0,1));
      if (motion && z<0) ctx.globalAlpha *= 1-.72*near;
      const core = .48+.59*grain*grain+.42*degree+.58*near;
      const size = 2*scale*((1-sparse)*core+sparse*(1.05+style.largePoint+.28*front)*growth)*
        (1-.18*open)*(kind===0 ? 1-.18*excess : 1)*(motion ? 1-.28*focus*near : 1);
      ctx.drawImage(grain<.45 ? warmDot : dot,x-size,y-size,2*size,2*size);
    }
    ctx.restore();
  }
  return {draw};
}

// 两段低对比度弧光。只烘焙一次背景，真实点的位置仍逐帧使用球面投影。
function arcBackdrop(doc, strength) {
  const disc = doc.createElement('canvas');
  const size = disc.width = disc.height = 288;
  const brush = disc.getContext('2d');
  const image = brush.createImageData(size,size);
  let seed = 194;
  for (let y=0,i=0;y<size;y++) for (let x=0;x<size;x++,i+=4) {
    const u = (2*(x+.5)/size-1)*1.4, v = (2*(y+.5)/size-1)*1.4;
    const r = Math.hypot(u,v), h = 1-r;
    const facing = (-.667*u-.745*v)/Math.max(.001,r);
    const side = Math.max(0,facing)**6, reverse = Math.max(0,-facing)**9;
    const key = Math.max(0,(-.58*u-.815*v)/Math.max(.001,r))**9;
    const ratio = .22*side+.75*key+.20*reverse;
    const distance = Math.abs(h);
    const grain = ((seed = (Math.imul(1664525,seed)+1013904223)>>>0) / 2**32);
    const haze = .5+.16*Math.sin(5*u+3*v)*Math.cos(7*v);
    const band = h-.042+.017*Math.sin((.80*u-.60*v)*4)+.013*(haze-.5);
    const spark = grain**10*(.68+3.21*haze**3);
    const edge = .22*Math.exp(-9*distance)+.26*Math.exp(-23*distance)+.12*Math.exp(-82*distance);
    const glow = Math.exp(-40*Math.abs(band))*(.42+spark+.29*haze)+
      Math.exp(-13*Math.abs(band))*(.055+.61*spark);
    const fine = .16*Math.exp(-128*Math.abs(band+.014))*Math.max(0,facing)**23;
    const light = strength*(ratio*(.18*edge+glow)+fine);
    const inside = clamp(h/.012,0,1);
    const depth = Math.sqrt(Math.max(0,1-r*r));
    const veil = inside*(.2+.75*haze)*(.58+.34*depth);
    image.data[i] = 9+255*(light+.008*veil);
    image.data[i+1] = 10+255*(.76*light+.010*veil);
    image.data[i+2] = 16+255*(.55*light+.018*veil);
    image.data[i+3] = 255*clamp((1.4-r)/.16,0,1);
  }
  brush.putImageData(image,0,0);
  return disc;
}

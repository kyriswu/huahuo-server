import { clamp } from './sphere.js';
import { focusTerrain } from './focus-art.js';
import { paintLight } from './node-emphasis.js';

// 在没有 WebGL 2 的 WebView 中只替换绘制方式。投影、深度、命中、曲线和相机仍共用。
export function createCanvasSky(ctx, { motion = false } = {}) {
  const doc = ctx.canvas.ownerDocument;
  const texture = motion ? null : focusTerrain(doc);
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
  // 低配和手势降级路径复用同一张无描边光斑，不在每帧构建渐变。
  const island = doc.createElement('canvas');
  island.width = island.height = 96;
  const brush = island.getContext('2d');
  const pool = brush.createRadialGradient(48,48,0,48,48,48);
  pool.addColorStop(0,'#ff9c511b');
  pool.addColorStop(.44,'#ff9c5109');
  pool.addColorStop(1,'#ff9c5100');
  brush.fillStyle = pool;
  brush.fillRect(0,0,96,96);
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

  function surface(x,y,r,material,rotation) {
    ctx.save();
    ctx.translate(x,y);
    ctx.scale(r,r);
    // 侧光落在球面左上方，冷色暗部延伸至右下方。
    const light = ctx.createRadialGradient(-.63,-.74,0,-.63,-.74,.87);
    light.addColorStop(0,'#ffbf866b');
    light.addColorStop(.28,'#eaa3681b');
    light.addColorStop(1,'#da965900');
    ctx.fillStyle = light;
    ctx.fillRect(-1.55,-1.65,1.85,1.85);
    ctx.beginPath();
    ctx.arc(0,0,1,0,Math.PI*2);
    ctx.clip();
    const globe = ctx.createRadialGradient(.36,.4,0,.36,.4,1.54);
    globe.addColorStop(0,'#090a10');
    globe.addColorStop(.61,'#11121a');
    globe.addColorStop(.82,'#211d20');
    globe.addColorStop(.966,'#624938');
    globe.addColorStop(1,'#edc494');
    ctx.fillStyle = globe;
    ctx.fillRect(-1,-1,2,2);
    ctx.globalAlpha = .22+.64*material;
    ctx.drawImage(texture,-1.4+rotation[2]*.38,-1.4+rotation[5]*.38,2.8,2.8);
    const rim = ctx.createRadialGradient(0,0,.76,0,0,1);
    rim.addColorStop(0,'#ffe1bd00');
    rim.addColorStop(.9,'#ecd5bb11');
    rim.addColorStop(1,'#ffdab953');
    ctx.fillStyle = rim;
    ctx.fillRect(-1,-1,2,2);
    ctx.restore();
  }

  function draw(points,length,{width,height,centerY,radius,style,dense,focus,zoom,rotation,count}) {
    ctx.save();
    if (motion) {
      ctx.fillStyle = '#090a10';
      ctx.fillRect(0,0,width,height);
    }
    ctx.globalAlpha = 1-.36*focus;
    if (motion) {
      backdrop ??= motionBackdrop(doc,style.material,count);
      const extent = 1.4*radius;
      ctx.drawImage(backdrop,width/2-extent,centerY-extent,2*extent,2*extent);
      ctx.globalCompositeOperation = 'lighter';
    } else surface(width/2,centerY,radius,style.material,rotation);
    const near = clamp((zoom-1)/2.75,0,1);
    const sparse = style.sparse*(1-near);
    const scale = .95-.23*dense;
    const growth = Math.sqrt(zoom);
    for (let i=0;i<length*8;i+=8) {
      const u=points[i], v=points[i+1], z=points[i+2], grain=points[i+3];
      const degree=points[i+4], kind=points[i+6], exposure=points[i+7];
      const x=width/2+radius*u, y=centerY+radius*v;
      const active = kind>=2 && z>0;
      const warm = kind===1 ? z>.32 : kind===-1 && z>.48;
      if (active || warm) {
        if (kind===1 && focus<1) {
          const r = radius*.35;
          ctx.globalAlpha = (1-focus)*clamp((z-.32)*4,0,1);
          ctx.drawImage(island,x-r,y-r,2*r,2*r);
        }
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
      if (motion && z<0) ctx.globalAlpha *= 1-.72*near;
      const core = .48+.59*grain*grain+.42*degree+.58*near;
      const size = 2*scale*((1-sparse)*core+sparse*(1.05+style.largePoint+.28*front)*growth)*(motion ? 1-.28*focus*near : 1);
      ctx.drawImage(grain<.45 ? warmDot : dot,x-size,y-size,2*size,2*size);
    }
    ctx.restore();
  }
  return {draw};
}

// 最低性能档预烘焙侧光及柔和暗部，移动时只缩放纹理。圆形星点仍逐帧使用真实球面投影。
function motionBackdrop(doc, material, count) {
  const disc = doc.createElement('canvas');
  const size = disc.width = disc.height = 288;
  const brush = disc.getContext('2d');
  const image = brush.createImageData(size,size);
  const strength = Math.min(1,.60+.40*Math.sqrt(count/900));
  for (let y=0,i=0;y<size;y++) for (let x=0;x<size;x++,i+=4) {
    const u = (2*(x+.5)/size-1)*1.4, v = (2*(y+.5)/size-1)*1.4;
    const r = Math.hypot(u,v), h = 1-r;
    const key = Math.max(0,(-.61*u-.792*v)/Math.max(.001,r));
    const side = key*key, sun = side**16;
    const distance = Math.abs(h);
    const glow = Math.exp(-distance*6.6)*(.065*side+.12*sun) +
      Math.exp(-distance*17)*(.068*side+.16*sun) + Math.exp(-distance*54)*(.072*side+.10*sun);
    const inside = clamp(h/.012,0,1);
    const depth = Math.sqrt(Math.max(0,1-r*r));
    const facing = Math.max(0,-.61*u-.67*v+.43*depth);
    const veil = Math.exp(-distance*6.8)*(.17*side+.118*sun+.009);
    const light = strength*(glow+inside*veil)+inside*(.016+.028*facing+.035*material*facing);
    const cool = inside*(.009+.009*depth);
    image.data[i] = 9+255*(light+.29*cool);
    image.data[i+1] = 10+255*(.74*light+.34*cool);
    image.data[i+2] = 16+255*(.56*light+.52*cool);
    image.data[i+3] = 255*clamp((1.4-r)/.16,0,1);
  }
  brush.putImageData(image,0,0);
  if (material) {
    brush.save();
    const radius = size/2.8;
    brush.beginPath();
    brush.arc(size/2,size/2,radius,0,Math.PI*2);
    brush.clip();
    brush.globalAlpha = .62*material;
    brush.drawImage(focusTerrain(doc),0,0,size,size);
    brush.restore();
  }
  return disc;
}

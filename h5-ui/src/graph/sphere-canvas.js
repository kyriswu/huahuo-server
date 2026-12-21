import { clamp } from './sphere.js';
import { focusTerrain } from './focus-art.js';
import { paintLight } from './node-emphasis.js';

// 在没有 WebGL 2 的 WebView 中只替换绘制方式。投影、深度、命中、曲线和相机仍共用。
export function createCanvasSky(ctx) {
  const doc = ctx.canvas.ownerDocument;
  const texture = focusTerrain(doc);
  const dot = doc.createElement('canvas');
  dot.width = dot.height = 32;
  const brush = dot.getContext('2d');
  const glow = brush.createRadialGradient(16,16,0,16,16,16);
  glow.addColorStop(0,'#fff9ee');
  glow.addColorStop(.42,'#ffedda');
  glow.addColorStop(.61,'#ffdfc437');
  glow.addColorStop(1,'#ffe2bb00');
  brush.fillStyle = glow;
  brush.fillRect(0,0,32,32);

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

  function draw(points,length,{width,centerY,radius,style,dense,focus,zoom,rotation}) {
    ctx.save();
    ctx.globalAlpha = 1-.36*focus;
    surface(width/2,centerY,radius,style.material,rotation);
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
        const selected = kind===3;
        ctx.globalAlpha = active ? .32+.68*focus : 1-.75*focus;
        paintLight(ctx,x,y,selected ? 5.4 : active ? 2.25 : 2.7,selected ? 37 : active ? 10 : 14,selected ? .68 : .48);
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
      const core = .48+.59*grain*grain+.42*degree+.58*near;
      const size = 2*scale*((1-sparse)*core+sparse*(1.05+style.largePoint+.28*front)*growth);
      ctx.drawImage(dot,x-size,y-size,2*size,2*size);
    }
    ctx.restore();
  }
  return {draw};
}

import { clamp } from './sphere.js';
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

  function draw(points,length,{width,height,centerY,radius,style,dense,focus,zoom}) {
    ctx.save();
    // 无 WebGL 和旋转降级时共用同一片柔光，切换绘制方式时也没有圆形亮边。
    ctx.fillStyle = '#0a0b12';
    ctx.fillRect(0,0,width,height);
    const x = width*.38, y = centerY*.78;
    const shine = ctx.createRadialGradient(x,y,0,x,y,radius*1.1);
    shine.addColorStop(0,'#ef976212');
    shine.addColorStop(1,'#ef976200');
    ctx.fillStyle = shine;
    ctx.fillRect(0,0,width,height);
    if (motion) ctx.globalCompositeOperation = 'lighter';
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

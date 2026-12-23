import { crowding, lensCurve, surfaceField } from './sphere.js';

const fieldSize = 32;
function program(gl,vertex,fragment) {
  function shader(kind,source){
    const s=gl.createShader(kind);
    gl.shaderSource(s,source);gl.compileShader(s);
    if(!gl.getShaderParameter(s,gl.COMPILE_STATUS)){const reason=gl.getShaderInfoLog(s);gl.deleteShader(s);throw Error('GRAPH_SHADER '+reason);}
    return s;
  }
  const vs=shader(gl.VERTEX_SHADER,vertex),fs=shader(gl.FRAGMENT_SHADER,fragment),p=gl.createProgram();
  gl.attachShader(p,vs);gl.attachShader(p,fs);gl.linkProgram(p);
  gl.deleteShader(vs);gl.deleteShader(fs);
  if(!gl.getProgramParameter(p,gl.LINK_STATUS)){const reason=gl.getProgramInfoLog(p);gl.deleteProgram(p);throw Error('GRAPH_SHADER '+reason);}
  return p;
}

// 两段不对称弧光暗示曲率，光源固定在视野左上，细纹随球面旋转。
const discVertex = `#version 300 es
uniform vec2 viewport;
uniform float centerY;
uniform float radius;
out vec2 p;
out vec2 screen;
void main(){
  vec2 corner = vec2(gl_VertexID==1 ? 3.0 : -1.0, gl_VertexID==2 ? 3.0 : -1.0);
  screen = .5 + corner*vec2(.5,-.5);
  p = (corner*viewport*vec2(.5,-.5)+vec2(0.,viewport.y*.5-centerY))/radius;
  gl_Position = vec4(corner, 0., 1.);
}`;
const discFragment = `#version 300 es
precision highp float;
in vec2 p;
in vec2 screen;
uniform vec2 viewport;
uniform float density;
uniform float focus;
uniform float arcStrength;
uniform float arcMix;
uniform float material;
uniform mat3 inverseView;
uniform highp sampler3D field;
out vec4 color;

// 远景固定在屏幕上，只使用与资产无关的噪声通道。球体遮挡时跳过整个片元的远景计算。
vec3 deepSky() {
  vec2 cell = screen*vec2(6.,9.);
  vec2 id = floor(cell);
  vec3 h = fract(vec3(id.xyx)*vec3(.1031,.1030,.0973)+.317);
  h += dot(h,h.yxz+33.33);
  vec3 seed = fract((h.xxy+h.yxx)*h.zyx);
  vec2 delta = (fract(cell)-(.07+.86*seed.xy))*viewport/vec2(6.,9.);
  float size = .31+.33*seed.z;
  float aa = .57/density;
  float dust = (1.-smoothstep(size-aa,size+aa,length(delta)))*(.125+.32*seed.z);
  vec3 light = vec3(.69,.81,1.)*dust;
  // 一缕冷色薄雾，沿右下边缘散开。没有独立的动画、绘制层或点击目标。
  float band = screen.y+.58*screen.x-1.24;
  if (abs(band)<.31 && screen.x>.21) {
    vec3 q = vec3(screen*.26,.59);
    float drift = texture(field,q).r-.5;
    float folds = texture(field,q*3.4+.12).r-.5;
    float detail = texture(field,q*13.7).r;
    float d = abs(band+.15*drift+.046*folds+.009*(detail-.5));
    float fog = (.50+.44*drift+.33*folds+.40*detail)*smoothstep(.21,.88,screen.x);
    float veil = .036*exp(-10.*d)+.032*exp(-56.*d);
    light += vec3(.28,.55,1.)*veil*fog*(1.-smoothstep(.21,.31,abs(band)));
  }
  return light;
}

float pixelGrain(vec2 v) {
  vec3 a=fract(v.xyx*vec3(.11369,.13787,.10971));
  a+=dot(a,a.yzx+19.19);
  return fract((a.x+a.y)*a.z);
}
float cloudGrain(vec3 q) {
  vec3 a=32.*q-.5;
  vec3 d=fract(a);
  return texture(field,(floor(a)+d*d*(3.-2.*d)+.5)/32.).r;
}
vec3 arcLight(float r,float h) {
  vec2 u=p/max(r,.001);
  float facing=dot(u,vec2(-.667,-.745));
  float side=pow(max(0.,facing),6.);
  float reverse=pow(max(0.,-facing),9.);
  float glint=pow(max(0.,facing),23.);
  float z=sqrt(max(0.,1.-dot(p,p)));
  vec3 q=inverseView*vec3(p,z);
  vec3 gold=vec3(1.,.66,.39), pearl=vec3(1.,.84,.68);
  float c=.80*p.x-.60*p.y;
  float dust=pixelGrain(gl_FragCoord.xy);
  float haze=cloudGrain(q*.082+.25);
  float flecks=texture(field,q*2.19*3.91+.17).r;
  float edge=exp(-abs(h)*9.)*.22+exp(-abs(h)*23.)*.26+exp(-abs(h)*82.)*.12;
  float key=pow(max(0.,dot(u,vec2(-.58,-.815))),9.);
  float ratio=side*.22+.75*key+.20*reverse;
  float band=h-.042+.017*sin(c*4.)+.013*(haze-.5);
  float spark=pow(dust,10.)*(.68+3.21*pow(flecks,3.));
  float light=exp(-abs(band)*40.)*(.42+spark+.29*haze)+exp(-abs(band)*13.)*(.055+spark*.61);
  float fine=exp(-abs(band+.014)*128.)*.16*glint;
  vec3 arc=(gold*.46+pearl*.54)*(ratio*(.18*edge+light)+fine);
  float inside=smoothstep(-.003,.009,h);
  return arc*arcStrength+vec3(.008,.010,.018)*(.2+.75*haze)*(.58+.34*z)*inside;
}

// 只在稀疏图上采样连续的地表纹理。与资产共用球坐标，光源固定在屏幕左上方。
vec3 terrain(vec3 q, float depth) {
  vec3 v = q*.105+.4;
  float broad = texture(field,v).r;
  float slope = texture(field,v*2.13+.16).r;
  float rock = texture(field,v*5.87-.32).r;
  float detail = texture(field,v*14.3+.7).r;
  float fine = texture(field,v*36.7-.32).r;
  float shade = clamp(.46 + dot(vec4(broad,slope,rock,detail)-.5,vec4(.62,.53,.48,.34)) + .22*(fine-.5),0.,1.);
  float sun = dot(p,vec2(-.669,-.743));
  float light = max(0.,sun);
  float lowSky = 1.-depth;
  float haze = (.64+shade*.86)*lowSky*lowSky;
  float horizon = 1./(1.+100.*depth*depth);
  float dusk = clamp(.63*sun+.44,0.,1.);
  float backlight = light*light*light*light;
  float sunward = max(0.,sun-.18*depth);
  float gold = sunward*sunward*(12.+53.*shade) + (2.+32.*shade)*dusk*dusk
    + backlight*(77.*haze+136.*horizon) + (.36+light)*22.*horizon+11.*haze;
  float cool = (.5+.5*depth)*(3.+9.*shade)+(horizon*22.+14.*haze)*(1.-light);
  return max(vec3(0.),gold*vec3(1.,.66+.12*backlight,.43+.18*backlight)+cool*vec3(.58,.75,1.)-3.)/255.;
}
vec3 body(vec3 atmosphere, float key) {
  const float k = ${lensCurve};
  float z = (sqrt((1.-k)*(1.-k)+4.*k*max(0.,1.-dot(p,p)))-(1.-k))/(2.*k);
  vec3 n = vec3(p*sqrt((1.+z)/(1.+k*z)),z);
  vec3 q = inverseView*n;
  float local = texture(field,.5+q*(.5-2./${fieldSize}.0)).g;
  // 近景保留暗部层次，使用真实节点密度。
  float facing = max(0.,dot(n,vec3(-.61,-.67,.43)));
  vec3 diffuse = vec3(.29,.34,.52)*(.018+.018*z) +
    vec3(1.,.73,.54)*(.015+.082*local)*(.23+.52*facing+.34*key*key);
  vec3 sky = atmosphere + diffuse;
  if (material > 0.) sky = mix(sky, terrain(q,z), material);
  return sky;
}
void main(){
  float r = length(p);
  float h = 1.0-r;
  vec3 tint = arcMix > 0. && h > -.34 ? arcLight(r,h)*arcMix*(1.-.48*focus) : vec3(0.);
  // 放大后让弧光逐步消退，仅留下低对比度的近景纹理，不重新点亮完整边缘。
  if (arcMix < 1. && h > 0.) {
    float light = max(0.,dot(p,vec2(-.61,-.792))/max(.001,r));
    tint += body(vec3(0.),light)*(1.-arcMix)*.48*smoothstep(.0,.02,h);
  }
  if (h < 0.) tint += deepSky()*smoothstep(.0,.08,-h)*(.72+.28*(1.-arcMix))*(1.-.48*focus);
  color = vec4(tint*mix(1.,.66,focus),1.);
}`;

// 每个顶点来自一份资产。粒径、光斑和高光在设备像素内一起抗锯齿。
const starVertex = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec4 style;
layout(location=2) in float exposure;
uniform vec2 viewport;
uniform float centerY;
uniform float radius;
uniform float density;
uniform float spread;
uniform float arcMix;
uniform float arcPointBlend;
uniform float sparse;
uniform float dense;
uniform float excess;
uniform float largePoint;
uniform float zoom;
uniform float focus;
out float core;
out float extent;
out float power;
out float flare;
out float warmth;
out float grain;
out float soft;
out float diffuseGlow;
out vec2 scatter;

void main(){
  vec2 p = position.xy;
  float z = position.z;
  grain = style.x;
  float degree = style.y;
  float prominence = style.z;
  float kind = style.w;
  float key = dot(p,vec2(-.73,-.684));
  float depth = smoothstep(-.05,.88,z);
  float sun = pow(max(0.,key),5.);
  float front = smoothstep(-.21,.06,z);
  float light = clamp(.15+.84*depth+.58*key+.70*sun,0.,1.);
  float closeup = smoothstep(1.,5.,zoom);
  float micro = (.47+.58*grain*grain+.15*degree)*spread;
  float glint = pow(max(0.,key),2.) * smoothstep(.60,1.,length(p)) * front;
  scatter = p * glint;
  float size = micro*(.73+.29*front+.12*depth);
  size += degree*prominence*(.56+.48*grain);
  size *= .78+.22*light;
  size += closeup*front*(1.9+degree*1.2+prominence*.9);
  float hot = smoothstep(.68,.88,degree)*prominence*front;
  flare = kind == 1. ? smoothstep(.22,.63,z) : 0.;
  warmth = max(flare, hot*(.24+.76*grain));
  core = mix(size, 2.91+closeup*1.9, flare);
  float daylight = (.41+.76*exposure+.14*prominence)*(.31+.83*light);
  float distanceLight = (.06+.24*exposure+.38*sun)*(1.-.85*closeup);
  power = mix(distanceLight,daylight,front);
  float facing = clamp((z+.12)*1.05,0.,1.);
  float reach = pow(zoom,.49);
  // 原型半径包含大部分透明的光斑，实芯仅占其中约四分之一。
  float sprite = (3.05+1.55*facing+3.2*largePoint)*reach;
  core = mix(core,.28*sprite,sparse*(1.-flare));
  power = mix(power,mix(.27+.28*largePoint,.99,facing)+.11*light,sparse);
  power = mix(power,1.,flare);
  soft = mix(.16, .73, 1.-front) + .51*(1.-exposure);
  power *= mix(1.,.37,focus);
  flare *= mix(1.,.23,focus);
  // 近景只放大点间距离，避免普通节点随着缩放一起变成大片实心圆。
  float browse = (1.-focus)*smoothstep(1.,3.75,zoom);
  float t = .57*grain+.43*exposure;
  float faint = .18+.70*t*t+.095*front+.105*smoothstep(.34,.86,degree);
  float small = .75+.91*t+.62*t*t+.27*degree;
  if (kind == 1.) {
    small = 2.54;
    faint = .85;
    warmth = mix(warmth,.98,browse*front);
    flare = mix(flare,.64*front,browse);
  } else {
    soft = mix(soft,.28+.39*(1.-exposure),browse);
  }
  core = mix(core,small,browse);
  power = mix(power,mix(.055,faint,front),browse);
  float quiet = focus*smoothstep(1.,3.1,zoom);
  core = mix(core,.53+.71*grain+.21*degree,quiet);
  power *= mix(1.,.61-.22*closeup+.18*(grain-.5),quiet);
  flare *= 1.-quiet;
  diffuseGlow = 0.;
  if (kind <= 0.) {
    float limb = 1.-smoothstep(0.,1.,(z+.08)*2.4);
    core *= .95*(1.-.24*dense);
    power *= 1.-dense*(.12+.59*limb);
    // 背光处只留冷白小点。微弱的散射不产生硬轮廓或衍射星芒。
    diffuseGlow = sparse*(.10+.14*largePoint+facing*(.62+.36*light+.40*largePoint))*(1.-focus)*(1.-browse);
    if (kind < 0.) {
      float recent = smoothstep(.36,.86,z)*(1.-focus);
      core = mix(core,2.55+.45*largePoint,recent);
      flare = mix(flare,.70+.16*largePoint,recent);
      diffuseGlow *= 1.-recent;
      warmth = mix(warmth,.86,recent);
      power = mix(power,1.,recent);
    }
  }
  if(kind >= 2.){
    float face = focus*smoothstep(0.,.075,z);
    core = mix(core,(kind == 3. ? 5.35 : 2.08)+.6*closeup,face);
    flare = face*(kind == 3. ? 1.52-.17*quiet : .57-.09*quiet);
    soft = mix(soft,.32+quiet*.31,face);
    warmth = mix(warmth,1.,face);
    power = mix(power,1.,face);
  }
  if (kind == 0. && excess > 0.) {
    float rim = smoothstep(.72,1.02,length(p));
    power *= 1.-excess*(.13+.58*rim);
    core *= 1.-.18*excess;
  }
  extent = core + max(1.5, 2.45*core + 25.*flare*flare + 10.*glint);
  if (kind <= 0. && sparse > 0.) {
    extent = max(extent,(9.+13.*largePoint)*.95*reach*sparse*(1.-browse)*(1.-focus));
  }
  float openView=arcMix*(1.-smoothstep(1.,3.,zoom))*(1.-focus);
  if (arcPointBlend > 0. && kind <= 1.) {
    // 稀疏图中的光点更小，少数已有高关联点和最新资产保留暖金亮芯。
    float blend=openView*arcPointBlend;
    float newer=kind<0.?smoothstep(.42,.82,z):0.;
    float hub=kind==1.?smoothstep(.25,.8,z):0.;
    float interest=max(hub,newer);
    float silverLight=smoothstep(.28,.93,.35*exposure+.44*grain+.21*degree);
    float sparkle=pow(silverLight,4.);
    float mask=front*(.28+.72*smoothstep(-.16,.72,z));
    float c=(.43+.34*grain+.72*silverLight+.11*degree)*(.81+.33*mask)+.13*front;
    float a=.12+.24*exposure+.21*grain+mask*(.42+.28*exposure)+light*.16+.14*front;
    float glowEnergy=(.19+.55*silverLight+.15*degree)*mask;
    core=mix(core,mix(c,2.35,interest),blend);
    power=mix(power,mix(a,1.,interest),blend);
    soft=mix(soft,.16+.16*(1.-exposure)+.6*(1.-front),blend);
    warmth=mix(warmth,mix(.26+.37*silverLight+.13*degree,.99,interest),blend);
    flare=mix(flare,mix(.43*sparkle*mask,.79,interest),blend);
    diffuseGlow=mix(diffuseGlow,mix(.52*glowEnergy,.23,interest),blend);
    extent=mix(extent,core+max(3.,2.3*core+28.*flare*flare+7.*glowEnergy),blend);
  }
  // 密集图的点群已足以定义外形，抑制近边缘亮点的横向散射。
  scatter*=1.-.83*openView;
  gl_Position = vec4((p*radius+vec2(0.,centerY-viewport.y*.5))*vec2(2.,-2.)/viewport,0.,1.);
  gl_PointSize = 2. * density * extent;
}`;

const starFragment = `#version 300 es
precision highp float;
in float core;
in float extent;
in float power;
in float flare;
in float warmth;
in float grain;
in float soft;
in float diffuseGlow;
in vec2 scatter;
out vec4 color;
void main(){
  vec2 uv = (gl_PointCoord - .5)*2.*extent;
  float d = length(uv);
  float edge = max(0.,d-core);
  float aa = max(fwidth(d)*.58,soft);
  float lit = 1.-smoothstep(core-aa,core+aa,d);
  vec3 silver = mix(vec3(1.,.80,.64),vec3(1.,.96,.90),grain);
  vec3 amber = mix(vec3(1.,1.,.89),vec3(1.,.57,.17), smoothstep(.46,1.,d/core));
  vec3 point = mix(silver,amber,warmth);
  float glow = .086*exp(-edge*.90);
  if(flare>.01){
    float u = edge / (.6+flare*.5);
    glow += flare * (.53*exp(-u*.43) + .24*exp(-u*.116));
    glow += smoothstep(1.,1.45,flare)*.13*exp(-edge*.051);
    // 细短的衍射光与平滑衰减共用亮芯，避免独立描边。
    float a = atan(uv.y,uv.x)+grain*3.;
    float ray = pow(abs(cos(a*4.)),48.);
    glow += .20*ray*smoothstep(.4,.96,flare)*(1.-smoothstep(1.,1.4,flare))*exp(-u*.15);
  }
  float strength = length(scatter);
  if(strength>.025){
    float across = abs(dot(uv,scatter)/strength);
    glow += strength*.28*exp(-across*1.95-d*.16);
  }
  vec3 halo = mix(vec3(1.,.74,.48),vec3(1.,.52,.19),warmth);
  vec3 radiance = (lit*point+(1.-lit)*glow*halo)*power;
  radiance += diffuseGlow*vec3(1.,.48,.19)*exp(-5.2*d/extent);
  color = vec4(radiance*(1.-smoothstep(.74,1.,d/extent)),1.);
}`;

export function createSky(gl) {
  const disc = program(gl,discVertex,discFragment);
  const stars = program(gl,starVertex,starFragment);
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_3D,texture);
  gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0,3,gl.FLOAT,false,32,0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1,4,gl.FLOAT,false,32,12);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2,1,gl.FLOAT,false,32,28);
  // 颜色使用预乘加法，亮点相邻时自然叠加。底色与页面安全区一致。
  gl.clearColor(9/255,10/255,16/255,1);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE,gl.ONE);

  function uniforms(program, names) {
    return Object.fromEntries(names.map(name => [name, gl.getUniformLocation(program, name)]));
  }
  const shared = ['viewport','centerY','radius','focus','density','arcMix'];
  const discInputs = uniforms(disc, [...shared,'inverseView','arcStrength','material']);
  const starInputs = uniforms(stars, [...shared,'spread','sparse','largePoint','dense','excess','zoom','arcPointBlend']);

  function draw(packed, length, { width, height, centerY, radius, zoom, density, focus, count, style, dense, rotation }) {
    gl.clear(gl.COLOR_BUFFER_BIT);
    // 3,000 以上由视野密度连续衰减，避免按数量重复缩小。
    const spread = clampSpread(Math.min(count,3000), radius);
    function use(p, inputs) {
      gl.useProgram(p);
      gl.uniform2f(inputs.viewport,width,height);
      gl.uniform1f(inputs.centerY,centerY);
      gl.uniform1f(inputs.radius,radius);
      gl.uniform1f(inputs.focus,focus);
      gl.uniform1f(inputs.arcMix,Math.max(0,1-.46*Math.max(0,zoom-1)));
    }
    use(disc, discInputs);
    gl.uniform1f(discInputs.density,density);
    // 行序旋转矩阵按列上传得到其逆，光源固定，纹理随节点旋转。
    gl.uniformMatrix3fv(discInputs.inverseView,false,rotation);
    gl.uniform1f(discInputs.arcStrength,style.arcStrength);
    gl.uniform1f(discInputs.material,style.material);
    gl.drawArrays(gl.TRIANGLES,0,3);
    use(stars, starInputs);
    gl.uniform1f(starInputs.density,density);
    gl.uniform1f(starInputs.spread,spread);
    gl.uniform1f(starInputs.sparse,style.sparse);
    gl.uniform1f(starInputs.largePoint,style.largePoint);
    gl.uniform1f(starInputs.dense,dense);
    gl.uniform1f(starInputs.excess,crowding(count,zoom,10000,50000));
    gl.uniform1f(starInputs.zoom,zoom);
    gl.uniform1f(starInputs.arcPointBlend,style.arcPointBlend);
    if (!length) return;
    gl.bufferData(gl.ARRAY_BUFFER,packed,gl.DYNAMIC_DRAW,0,length*8);
    gl.drawArrays(gl.POINTS,0,length);
  }
  return {
    draw,
    setSurface(points) {
      const texels = surfaceField(points,fieldSize);
      gl.texImage3D(gl.TEXTURE_3D,0,gl.RG8,fieldSize,fieldSize,fieldSize,0,gl.RG,gl.UNSIGNED_BYTE,texels);
    },
    destroy() {
      gl.deleteTexture(texture);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(disc);
      gl.deleteProgram(stars);
    },
  };
}

function clampSpread(count, radius) {
  return Math.max(.69,Math.min(1.6,Math.pow(radius * .30 / Math.sqrt(count), .48)));
}

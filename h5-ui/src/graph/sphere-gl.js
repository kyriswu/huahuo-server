import { skyNoise } from './sphere.js';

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

// 保留左上的暖光和远处的薄雾，背景连续铺满视野，不沿半径勾边。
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
uniform highp sampler3D field;
out vec4 color;

// 远景固定在屏幕上，不随节点一起旋转。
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

void main(){
  vec3 bg = deepSky()*.72;
  vec2 q = p-vec2(-.26,-.29);
  float cloud = exp(-dot(q,q)*1.7);
  float glow = exp(-dot(p,p)*1.65);
  color = vec4(bg+vec3(.043,.026,.014)*cloud+vec3(.009,.010,.018)*glow,1.);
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
uniform float sparse;
uniform float dense;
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
  float light = clamp(.23+.84*depth+.28*key+.23*sun,0.,1.);
  float closeup = smoothstep(1.,5.,zoom);
  float micro = (.47+.58*grain*grain+.15*degree)*spread;
  float glint = .27*pow(max(0.,key),2.) * smoothstep(.60,1.,length(p)) * front;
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
  extent = core + max(1.5, 2.45*core + 25.*flare*flare + 10.*glint);
  if (kind <= 0. && sparse > 0.) {
    extent = max(extent,(9.+13.*largePoint)*.95*reach*sparse*(1.-browse)*(1.-focus));
  }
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
  gl.texImage3D(gl.TEXTURE_3D,0,gl.R8,fieldSize,fieldSize,fieldSize,0,gl.RED,gl.UNSIGNED_BYTE,skyNoise(fieldSize));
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
  const shared = ['viewport','centerY','radius','density'];
  const discInputs = uniforms(disc, shared);
  const starInputs = uniforms(stars, [...shared,'focus','spread','sparse','largePoint','dense','zoom']);

  function draw(packed, length, { width, height, centerY, radius, zoom, density, focus, count, style, dense }) {
    gl.clear(gl.COLOR_BUFFER_BIT);
    // 3,000 以上由视野密度连续衰减，避免按数量重复缩小。
    const spread = clampSpread(Math.min(count,3000), radius);
    function use(p, inputs) {
      gl.useProgram(p);
      gl.uniform2f(inputs.viewport,width,height);
      gl.uniform1f(inputs.centerY,centerY);
      gl.uniform1f(inputs.radius,radius);
      gl.uniform1f(inputs.density,density);
    }
    use(disc, discInputs);
    gl.drawArrays(gl.TRIANGLES,0,3);
    use(stars, starInputs);
    gl.uniform1f(starInputs.focus,focus);
    gl.uniform1f(starInputs.spread,spread);
    gl.uniform1f(starInputs.sparse,style.sparse);
    gl.uniform1f(starInputs.largePoint,style.largePoint);
    gl.uniform1f(starInputs.dense,dense);
    gl.uniform1f(starInputs.zoom,zoom);
    if (!length) return;
    gl.bufferData(gl.ARRAY_BUFFER,packed,gl.DYNAMIC_DRAW,0,length*8);
    gl.drawArrays(gl.POINTS,0,length);
  }
  return {
    draw,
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

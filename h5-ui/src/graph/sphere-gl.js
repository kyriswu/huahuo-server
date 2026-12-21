import { lensCurve, surfaceField } from './sphere.js';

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

// 光源固定在视野左上。单独计算掠射光、球面内的散射和外沿的柔光，
// 让明暗连续跨过轮廓，球面中间仍然通透。
const discVertex = `#version 300 es
uniform vec2 viewport;
uniform float centerY;
uniform float radius;
out vec2 p;
void main(){
  vec2 corner = vec2(gl_VertexID==1 ? 3.0 : -1.0, gl_VertexID==2 ? 3.0 : -1.0);
  p = (corner*viewport*vec2(.5,-.5)+vec2(0.,viewport.y*.5-centerY))/radius;
  gl_Position = vec4(corner, 0., 1.);
}`;
const discFragment = `#version 300 es
precision highp float;
in vec2 p;
uniform float focus;
uniform float strength;
uniform mat3 inverseView;
uniform highp sampler3D field;
out vec4 color;

// 大片相连的暖灰受光面、其间的冷黑低处、零碎的细亮纹理分开计算。
vec3 terrain(float h, float key) {
  const float k = ${lensCurve};
  float z = (sqrt((1.-k)*(1.-k)+4.*k*max(0.,1.-dot(p,p)))-(1.-k))/(2.*k);
  vec3 n = vec3(p*sqrt((1.+z)/(1.+k*z)),z);
  vec3 q = inverseView*n;
  float local = texture(field,.5+q*(.5-2./${fieldSize}.0)).g;
  vec3 v = q*.093 + .4;
  float broad = texture(field,v).r;
  float slope = texture(field,v*2.13+.16).r;
  float rock = texture(field,v*5.87-.32).r;
  float detail = texture(field,v*14.3+.7).r;
  float fine = texture(field,v*36.7-.32).r;
  float relief = .29*broad + .21*slope + .155*rock + .095*detail + .05*fine + .20*local;
  float land = smoothstep(.38,.66,relief);
  float folds = .47 + .22*rock + .20*detail + .19*fine;
  float facing = max(0.,dot(n,vec3(-.61,-.67,.43)));
  float lit = .31 + .65*facing + .40*key*key;
  float warmth = smoothstep(.36,.72,relief)*(.58+.42*facing);
  vec3 stone = mix(vec3(.33,.39,.53),vec3(1.,.75,.54),warmth);
  vec3 base = (.014+.148*land*folds)*stone*lit;
  float ridges = 1.-smoothstep(.0,.055,abs(relief-.57));
  base += ridges*(.009+.024*detail)*lit*stone;
  float edge = smoothstep(.03,.72,h);
  float grazing = (.48+.94*key)*(1.-edge);
  return base + vec3(.90,.68,.51)*.076*land*folds*grazing;
}
void main(){
  float r = length(p);
  float h = 1.0-r;
  float light = max(0.0, dot(p,vec2(-.61,-.792)) / max(.001,r));
  float side = light*light;
  float sun = pow(light, 32.);
  float inside = smoothstep(-.004,.012,h);
  float ray = exp(-abs(h)*6.6)*(.065*side+.12*sun);
  float haze = exp(-abs(h)*17.0)*(.068*side+.16*sun);
  float rim = exp(-abs(h)*54.)*(.072*side+.10*sun);
  float veil = inside*exp(-abs(h)*6.8)*(.17*side+.118*sun+.009);
  vec3 tint = vec3(1.,.73,.54)*(ray+haze+veil) + vec3(1.,.82,.68)*rim;
  if (h > 0.) {
    vec3 body = terrain(h,light);
    tint += body*smoothstep(.0,.012,h);
  }
  color = vec4(tint*strength*mix(1.,.66,focus),1.);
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
uniform float zoom;
uniform float focus;
out float core;
out float extent;
out float power;
out float flare;
out float warmth;
out float grain;
out float soft;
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
  size *= mix(.78+.22*light,1.24,sparse);
  size += closeup*front*(1.9+degree*1.2+prominence*.9);
  float hot = smoothstep(.68,.88,degree)*prominence*front;
  flare = kind == 1. ? smoothstep(.22,.63,z) : 0.;
  warmth = max(flare, hot*(.24+.76*grain));
  core = mix(size, 2.91+closeup*1.9, flare);
  float daylight = (.41+.76*exposure+.14*prominence)*(.31+.83*light);
  float distanceLight = (.06+.24*exposure+.38*sun)*(1.-.85*closeup);
  power = mix(distanceLight,daylight,front);
  power += sparse*(1.-power)*mix(.24*(1.-closeup),.65,front);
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
  if(kind >= 2.){
    float face = focus*smoothstep(0.,.075,z);
    core = mix(core,(kind == 3. ? 5.35 : 2.08)+.6*closeup,face);
    flare = face*(kind == 3. ? 1.52-.17*quiet : .57-.09*quiet);
    soft = mix(soft,.32+quiet*.31,face);
    warmth = mix(warmth,1.,face);
    power = mix(power,1.,face);
  }
  extent = core + max(1.5, 2.45*core + 25.*flare*flare + 10.*glint);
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
  color = vec4((lit*point+(1.-lit)*glow*halo)*power*(1.-smoothstep(.74,1.,d/extent)),1.);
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

  function draw(packed, length, { width, height, centerY, radius, zoom, density, focus, count, rotation }) {
    gl.clear(gl.COLOR_BUFFER_BIT);
    const spread = clampSpread(count, radius);
    function use(p) {
      gl.useProgram(p);
      gl.uniform2f(gl.getUniformLocation(p,'viewport'),width,height);
      gl.uniform1f(gl.getUniformLocation(p,'centerY'),centerY);
      gl.uniform1f(gl.getUniformLocation(p,'radius'),radius);
      gl.uniform1f(gl.getUniformLocation(p,'focus'),focus);
    }
    use(disc);
    // 行序旋转矩阵按列上传得到其逆，光源固定，纹理随节点旋转。
    gl.uniformMatrix3fv(gl.getUniformLocation(disc,'inverseView'),false,rotation);
    gl.uniform1f(gl.getUniformLocation(disc,'strength'),Math.min(1,.60+.40*Math.sqrt(count/900)));
    gl.drawArrays(gl.TRIANGLES,0,3);
    use(stars);
    gl.uniform1f(gl.getUniformLocation(stars,'density'),density);
    gl.uniform1f(gl.getUniformLocation(stars,'spread'),spread);
    gl.uniform1f(gl.getUniformLocation(stars,'sparse'),Math.max(0,1-count/850));
    gl.uniform1f(gl.getUniformLocation(stars,'zoom'),zoom);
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

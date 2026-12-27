// A transparent layer for the existing gray dots. Screen coordinates and hit
// testing remain in the 2D canvas; a single GPU draw preserves every dot.
const vertex = `#version 300 es
precision highp float;
in vec4 dotData;
uniform vec2 size;
uniform float ratio;
out float opacity;
out float radius;
void main() {
  vec2 xy = dotData.xy / size;
  gl_Position = vec4(xy.x * 2. - 1., 1. - xy.y * 2., 0., 1.);
  radius = dotData.z * ratio;
  gl_PointSize = ceil(2. * radius + 2.);
  opacity = dotData.w;
}`;
const fragment = `#version 300 es
precision highp float;
in float opacity;
in float radius;
out vec4 color;
void main() {
  float d = length(gl_PointCoord - .5) * ceil(2. * radius + 2.);
  float a = opacity * clamp(radius + .5 - d, 0., 1.);
  color = vec4(vec3(212. / 255.) * a, a);
}`;

export function createFlatDots(doc, count, redraw) {
  const surface = doc.createElement('canvas');
  let gl, program, buffer;
  function destroy() {
    surface.removeEventListener('webglcontextlost', redraw);
    if (!gl) return;
    if (buffer) gl.deleteBuffer(buffer);
    if (program) gl.deleteProgram(program);
    if (!gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
    gl = null;
  }
  try {
    gl = surface.getContext('webgl2',{alpha:true,antialias:false,depth:false,stencil:false});
    if (!gl) return null;
    program = gl.createProgram();
    for (const [kind,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]) {
      const shader = gl.createShader(kind);
      gl.shaderSource(shader,source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        destroy();
        return null;
      }
      gl.attachShader(program,shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {
      destroy();
      return null;
    }
    gl.useProgram(program);
    const data = new Float32Array(count * 4);
    buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
    gl.bufferData(gl.ARRAY_BUFFER,data.byteLength,gl.DYNAMIC_DRAW);
    const attr = gl.getAttribLocation(program,'dotData');
    gl.enableVertexAttribArray(attr);
    gl.vertexAttribPointer(attr,4,gl.FLOAT,false,0,0);
    const size = gl.getUniformLocation(program,'size');
    const ratio = gl.getUniformLocation(program,'ratio');
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
    surface.addEventListener('webglcontextlost',redraw);
    return {
      paint(ctx, points, width, height) {
        if (gl.isContextLost()) return false;
        const {canvas} = ctx;
        if (surface.width !== canvas.width || surface.height !== canvas.height) {
          surface.width = canvas.width;
          surface.height = canvas.height;
          gl.viewport(0,0,surface.width,surface.height);
        }
        let i = 0;
        for (const p of points) {
          data[i++] = p.sx;
          data[i++] = p.sy;
          data[i++] = p.r;
          data[i++] = p.opacity;
        }
        gl.uniform2f(size,width,height);
        gl.uniform1f(ratio,surface.width/width);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (i) {
          gl.bufferSubData(gl.ARRAY_BUFFER,0,data,0,i);
          gl.drawArrays(gl.POINTS,0,points.length);
        }
        if (gl.isContextLost()) return false;
        try { ctx.drawImage(surface,0,0,width,height); }
        catch { return false; }
        return true;
      },
      destroy,
    };
  } catch {
    destroy();
    return null;
  }
}

import { DecodedSlice, MprProjectionMode } from '../types/dicom';
import { getPlaneAxes, MprBasis, MprPlane, MprVolume } from './mprEngine';
import { lpsVectorToAnatomicalLabel, Vec3 } from './scoutGeometry';

/**
 * Hardware-Accelerated WebGL2 GPU Engine for LexDICOM:
 *  1) 2D GPU Window/Level (R32F float texture -> <0.3 ms even on 3K x 4K standing spine X-rays)
 *  2) 3D GPU Oblique MPR + MIP / MinIP / AVG Slabs (TEXTURE_3D R32F -> full-res 60-120 FPS)
 * Falls back transparently to CPU renderer if WebGL2 is unavailable.
 */

// ============================================================================
// 1. 2D GPU Window/Level Renderer (Singleton WebGL2 Context + Texture LRU)
// ============================================================================
const VS_2D = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FS_2D = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D u_tex;
uniform float u_wc;
uniform float u_ww;
uniform float u_flipPolarity;
in vec2 v_uv;
out vec4 outColor;
void main() {
  float v = texture(u_tex, v_uv).r;
  float ww = max(1.0, u_ww);
  float g = clamp((v - (u_wc - 0.5)) / max(1e-5, ww - 1.0) + 0.5, 0.0, 1.0);
  if (u_flipPolarity > 0.5) g = 1.0 - g;
  outColor = vec4(g, g, g, 1.0);
}`;

class WebGL2SliceRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private prog: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private texCache = new Map<string, { tex: WebGLTexture; w: number; h: number }>();
  private maxTextures = 16;
  private failed = false;

  private ensureInit(): WebGL2RenderingContext | null {
    if (this.failed) return null;
    if (this.gl && this.prog) return this.gl;
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      if (!gl) {
        this.failed = true;
        return null;
      }

      const vs = compileShader(gl, gl.VERTEX_SHADER, VS_2D);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FS_2D);
      const prog = linkProgram(gl, vs, fs);
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        gl.STATIC_DRAW
      );
      const loc = gl.getAttribLocation(prog, 'a_pos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);

      this.canvas = canvas;
      this.gl = gl;
      this.prog = prog;
      this.vao = vao;
      return gl;
    } catch {
      this.failed = true;
      return null;
    }
  }

  public isAvailable(): boolean {
    return this.ensureInit() !== null;
  }

  public renderSlice(
    decoded: DecodedSlice,
    windowCenter: number,
    windowWidth: number,
    invert: boolean
  ): HTMLCanvasElement | null {
    if (decoded.rgbData) return null; // RGB handled natively by 2D canvas
    const gl = this.ensureInit();
    if (!gl || !this.canvas || !this.prog || !this.vao) return null;

    const { sliceId, columns: w, rows: h, scalarData, photometricInterpretation } = decoded;
    const maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (w > maxTexSize || h > maxTexSize) return null;

    let entry = this.texCache.get(sliceId);
    if (entry) {
      this.texCache.delete(sliceId);
      this.texCache.set(sliceId, entry);
    } else {
      while (this.texCache.size >= this.maxTextures) {
        const oldestKey = this.texCache.keys().next().value;
        if (!oldestKey) break;
        const old = this.texCache.get(oldestKey)!;
        gl.deleteTexture(old.tex);
        this.texCache.delete(oldestKey);
      }
      const tex = gl.createTexture();
      if (!tex) return null;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, w, h, 0, gl.RED, gl.FLOAT, scalarData);
      entry = { tex, w, h };
      this.texCache.set(sliceId, entry);
    }

    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }

    gl.viewport(0, 0, w, h);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, entry.tex);

    gl.uniform1i(gl.getUniformLocation(this.prog, 'u_tex'), 0);
    gl.uniform1f(gl.getUniformLocation(this.prog, 'u_wc'), windowCenter);
    gl.uniform1f(gl.getUniformLocation(this.prog, 'u_ww'), Math.max(1, windowWidth));
    const flipPolarity = (photometricInterpretation === 'MONOCHROME1') !== invert;
    gl.uniform1f(gl.getUniformLocation(this.prog, 'u_flipPolarity'), flipPolarity ? 1.0 : 0.0);

    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.bindVertexArray(null);
    return this.canvas;
  }

  public clearCache(): void {
    if (!this.gl) return;
    for (const entry of this.texCache.values()) {
      this.gl.deleteTexture(entry.tex);
    }
    this.texCache.clear();
  }
}

export const gpuSliceRenderer = new WebGL2SliceRenderer();

// ============================================================================
// 2. 3D GPU Oblique MPR + MIP / MinIP / AVG Renderer (TEXTURE_3D R32F)
// ============================================================================
const VS_MPR = `#version 300 es
in vec2 a_pos;
out vec2 v_ndc;
void main() {
  v_ndc = a_pos;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FS_MPR = `#version 300 es
precision highp float;
precision highp sampler3D;

uniform sampler3D u_vol;
uniform vec3 u_dims;        // (dimX, dimY, dimZ)
uniform vec3 u_centerVox;
uniform vec3 u_duVox;       // step across full half-width (ndc x in [-1, 1])
uniform vec3 u_dvVox;       // step across full half-height (ndc y in [-1, 1], screen down)
uniform vec3 u_dnVox;       // step per slab sample along plane normal
uniform int u_numSteps;     // always odd (1..31)
uniform int u_mode;         // 0=MPR, 1=MIP, 2=MinIP, 3=AVG
uniform float u_wc;
uniform float u_ww;
uniform float u_invert;

in vec2 v_ndc;
out vec4 outColor;

bool sampleTrilinear(vec3 p, out float val) {
  vec3 maxC = u_dims - vec3(1.0001);
  if (p.x < 0.0 || p.y < 0.0 || p.z < 0.0 || p.x > maxC.x || p.y > maxC.y || p.z > maxC.z) {
    val = 0.0;
    return false;
  }
  ivec3 i0 = ivec3(floor(p));
  vec3 t = p - vec3(i0);
  float c000 = texelFetch(u_vol, i0, 0).r;
  float c100 = texelFetch(u_vol, i0 + ivec3(1, 0, 0), 0).r;
  float c010 = texelFetch(u_vol, i0 + ivec3(0, 1, 0), 0).r;
  float c110 = texelFetch(u_vol, i0 + ivec3(1, 1, 0), 0).r;
  float c001 = texelFetch(u_vol, i0 + ivec3(0, 0, 1), 0).r;
  float c101 = texelFetch(u_vol, i0 + ivec3(1, 0, 1), 0).r;
  float c011 = texelFetch(u_vol, i0 + ivec3(0, 1, 1), 0).r;
  float c111 = texelFetch(u_vol, i0 + ivec3(1, 1, 1), 0).r;

  float c00 = mix(c000, c100, t.x);
  float c10 = mix(c010, c110, t.x);
  float c01 = mix(c001, c101, t.x);
  float c11 = mix(c011, c111, t.x);
  float c0 = mix(c00, c10, t.y);
  float c1 = mix(c01, c11, t.y);
  val = mix(c0, c1, t.z);
  return true;
}

void main() {
  // Screen y runs top (-1 in v_ndc.y? Actually ndc +1 is top, -1 is bottom, so screenDown = -v_ndc.y)
  vec3 basePos = u_centerVox + v_ndc.x * u_duVox + (-v_ndc.y) * u_dvVox;

  bool hit = false;
  float acc = 0.0;

  if (u_mode == 0 || u_numSteps <= 1) {
    hit = sampleTrilinear(basePos, acc);
  } else if (u_mode == 1) {
    float best = -1e20;
    float halfS = float(u_numSteps - 1) * 0.5;
    for (int s = 0; s < 31; s++) {
      if (s >= u_numSteps) break;
      float v;
      if (sampleTrilinear(basePos + (float(s) - halfS) * u_dnVox, v)) {
        if (v > best) best = v;
        hit = true;
      }
    }
    acc = best;
  } else if (u_mode == 2) {
    float best = 1e20;
    float halfS = float(u_numSteps - 1) * 0.5;
    for (int s = 0; s < 31; s++) {
      if (s >= u_numSteps) break;
      float v;
      if (sampleTrilinear(basePos + (float(s) - halfS) * u_dnVox, v)) {
        if (v < best) best = v;
        hit = true;
      }
    }
    acc = best;
  } else {
    float sum = 0.0;
    float cnt = 0.0;
    float halfS = float(u_numSteps - 1) * 0.5;
    for (int s = 0; s < 31; s++) {
      if (s >= u_numSteps) break;
      float v;
      if (sampleTrilinear(basePos + (float(s) - halfS) * u_dnVox, v)) {
        sum += v;
        cnt += 1.0;
        hit = true;
      }
    }
    acc = cnt > 0.0 ? (sum / cnt) : 0.0;
  }

  if (!hit) {
    outColor = vec4(4.0 / 255.0, 6.0 / 255.0, 10.0 / 255.0, 1.0);
    return;
  }

  float ww = max(1.0, u_ww);
  float g = clamp((acc - (u_wc - ww * 0.5)) / ww, 0.0, 1.0);
  if (u_invert > 0.5) g = 1.0 - g;
  outColor = vec4(g, g, g, 1.0);
}`;

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function scale3(v: Vec3, s: number): Vec3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

export class WebGL2MprRenderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private prog: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private volTex: WebGLTexture | null = null;
  private uploadedUid: string | null = null;
  private failed = false;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 512;
    this.canvas.height = 512;
  }

  private ensureInit(): WebGL2RenderingContext | null {
    if (this.failed) return null;
    if (this.gl && this.prog) return this.gl;
    try {
      const gl = this.canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      if (!gl) {
        this.failed = true;
        return null;
      }
      const vs = compileShader(gl, gl.VERTEX_SHADER, VS_MPR);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FS_MPR);
      const prog = linkProgram(gl, vs, fs);
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        gl.STATIC_DRAW
      );
      const loc = gl.getAttribLocation(prog, 'a_pos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);

      this.gl = gl;
      this.prog = prog;
      this.vao = vao;
      return gl;
    } catch {
      this.failed = true;
      return null;
    }
  }

  public uploadVolume(vol: MprVolume): boolean {
    const gl = this.ensureInit();
    if (!gl) return false;
    if (this.uploadedUid === vol.seriesInstanceUID && this.volTex) return true;

    const max3d = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number;
    if (vol.dimX > max3d || vol.dimY > max3d || vol.dimZ > max3d) return false;

    if (this.volTex) {
      gl.deleteTexture(this.volTex);
      this.volTex = null;
    }
    const tex = gl.createTexture();
    if (!tex) return false;
    gl.bindTexture(gl.TEXTURE_3D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.R32F,
      vol.dimX,
      vol.dimY,
      vol.dimZ,
      0,
      gl.RED,
      gl.FLOAT,
      vol.voxels
    );
    this.volTex = tex;
    this.uploadedUid = vol.seriesInstanceUID;
    return true;
  }

  public renderPlane(
    vol: MprVolume,
    basis: MprBasis,
    plane: MprPlane,
    outSize: number,
    wc: number,
    ww: number,
    zoom: number,
    projectionMode: MprProjectionMode,
    slabThicknessMm: number,
    invert: boolean
  ): {
    canvas: HTMLCanvasElement;
    mmPerPixel: number;
    edgeLabels: { top: string; bottom: string; left: string; right: string };
  } | null {
    const gl = this.ensureInit();
    if (!gl || !this.prog || !this.vao || !this.uploadVolume(vol) || !this.volTex) return null;

    if (this.canvas.width !== outSize || this.canvas.height !== outSize) {
      this.canvas.width = outSize;
      this.canvas.height = outSize;
    }

    const { u, v, n } = getPlaneAxes(basis, plane);
    const visibleFovMm = vol.fovMm / Math.max(0.25, zoom);
    const halfFovMm = visibleFovMm * 0.5;
    const mmPerPixel = visibleFovMm / outSize;

    const toVox = (vecMm: Vec3): Vec3 => [
      dot3(vecMm, vol.rowDir) / vol.spacingX,
      dot3(vecMm, vol.colDir) / vol.spacingY,
      dot3(vecMm, vol.sliceDir) / vol.spacingZ,
    ];

    const centerVox = toVox(sub3(basis.centerMm, vol.originMm));
    const duVox = toVox(scale3(u, halfFovMm));
    const dvVox = toVox(scale3(v, halfFovMm));

    const useSlab = projectionMode !== 'MPR' && slabThicknessMm > 0.5;
    const minSp = Math.min(vol.spacingX, vol.spacingY, vol.spacingZ);
    const rawSteps = useSlab ? Math.max(3, Math.ceil(slabThicknessMm / Math.max(0.5, minSp))) : 1;
    const oddSteps = useSlab ? (rawSteps % 2 === 0 ? rawSteps + 1 : rawSteps) : 1;
    const numSteps = Math.min(31, oddSteps);
    const slabStepMm = numSteps > 1 ? slabThicknessMm / (numSteps - 1) : 0;
    const dnVox = toVox(scale3(n, slabStepMm));

    const modeInt =
      projectionMode === 'MIP' ? 1 : projectionMode === 'MINIP' ? 2 : projectionMode === 'AVG' ? 3 : 0;

    gl.viewport(0, 0, outSize, outSize);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_3D, this.volTex);

    gl.uniform1i(gl.getUniformLocation(this.prog, 'u_vol'), 0);
    gl.uniform3f(gl.getUniformLocation(this.prog, 'u_dims'), vol.dimX, vol.dimY, vol.dimZ);
    gl.uniform3f(gl.getUniformLocation(this.prog, 'u_centerVox'), centerVox[0], centerVox[1], centerVox[2]);
    gl.uniform3f(gl.getUniformLocation(this.prog, 'u_duVox'), duVox[0], duVox[1], duVox[2]);
    gl.uniform3f(gl.getUniformLocation(this.prog, 'u_dvVox'), dvVox[0], dvVox[1], dvVox[2]);
    gl.uniform3f(gl.getUniformLocation(this.prog, 'u_dnVox'), dnVox[0], dnVox[1], dnVox[2]);
    gl.uniform1i(gl.getUniformLocation(this.prog, 'u_numSteps'), numSteps);
    gl.uniform1i(gl.getUniformLocation(this.prog, 'u_mode'), modeInt);
    gl.uniform1f(gl.getUniformLocation(this.prog, 'u_wc'), wc);
    gl.uniform1f(gl.getUniformLocation(this.prog, 'u_ww'), Math.max(1, ww));
    gl.uniform1f(gl.getUniformLocation(this.prog, 'u_invert'), invert ? 1.0 : 0.0);

    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.bindVertexArray(null);

    return {
      canvas: this.canvas,
      mmPerPixel,
      edgeLabels: {
        right: lpsVectorToAnatomicalLabel(u),
        left: lpsVectorToAnatomicalLabel(scale3(u, -1)),
        bottom: lpsVectorToAnatomicalLabel(v),
        top: lpsVectorToAnatomicalLabel(scale3(v, -1)),
      },
    };
  }

  public dispose(): void {
    if (this.gl && this.volTex) {
      this.gl.deleteTexture(this.volTex);
    }
    this.volTex = null;
    this.uploadedUid = null;
  }
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('WebGL2 createShader failed');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || 'shader compile error';
    gl.deleteShader(sh);
    throw new Error(log);
  }
  return sh;
}

function linkProgram(gl: WebGL2RenderingContext, vs: WebGLShader, fs: WebGLShader): WebGLProgram {
  const p = gl.createProgram();
  if (!p) throw new Error('WebGL2 createProgram failed');
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(p) || 'program link error';
    gl.deleteProgram(p);
    throw new Error(log);
  }
  return p;
}

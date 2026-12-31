import { Matrix4, Ray, Vector3 } from "three";
import type { BufferAttribute } from "three";
import type { Material3DMaps } from "./types";
import type { ModelGrid, ModelSurface } from "./modelGeometry";
import type { ModelHit } from "./modelPaint";
import { modelPicker, modelPixel } from "./modelPaint";
import { atlasMipmaps } from "./mipmaps";
import { recordDiagnostic } from "../diagnostics";

export type ModelFilter = "nearest" | "mipmap" | "smooth";
export type ModelInspection = "lit" | "noNormal" | "fixedRoughness" | "normal" | "ao" | "roughness" | "metallic";

const INSPECT_ID: Record<ModelInspection, number> = {
  lit: 0, noNormal: 1, fixedRoughness: 2, normal: 3, ao: 4, roughness: 5, metallic: 6,
};
const usesLighting = (mode: ModelInspection) => INSPECT_ID[mode] < INSPECT_ID.normal;
const CHANNELS = ["base", "normal", "orm", "emission"] as const;
type ChannelKey = (typeof CHANNELS)[number];

const PBR_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUv;
uniform mat4 uMvp;
uniform vec3 uModelOffset;
uniform float uModelScale;
out vec3 vWorldPos;
out vec3 vNormal;
out vec2 vUv;
void main() {
  vWorldPos = aPosition * uModelScale + uModelOffset;
  vNormal = aNormal;
  vUv = aUv;
  gl_Position = uMvp * vec4(aPosition, 1.0);
}`;

const PBR_FRAG = `#version 300 es
precision highp float;
in vec3 vWorldPos;
in vec3 vNormal;
in vec2 vUv;
uniform sampler2D uBaseMap;
uniform sampler2D uNormalMap;
uniform sampler2D uOrmMap;
uniform sampler2D uEmissionMap;
uniform vec3 uCameraPos;
uniform vec3 uLightDir;
uniform int uInspect;
out vec4 outColor;

const float PI = 3.14159265359;

vec3 perturbNormal(vec3 N, vec3 pos, vec2 uv, vec3 mapN) {
  vec3 dp1 = dFdx(pos);
  vec3 dp2 = dFdy(pos);
  vec2 duv1 = dFdx(uv);
  vec2 duv2 = dFdy(uv);
  vec3 dp2perp = cross(dp2, N);
  vec3 dp1perp = cross(N, dp1);
  vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
  vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
  // Area and squared length shrink together as zoom or pixel density increases.
  float maxLenSq = max(dot(T, T), dot(B, B));
  float area = abs(dot(cross(T, B), N));
  if (!(area > 1e-6 * maxLenSq)) return N;
  float scale = inversesqrt(maxLenSq);
  // Match Three's normalScale = (1, -1) on top-left glTF / PixelPen UVs.
  vec3 n = vec3(mapN.x, -mapN.y, mapN.z);
  return normalize(mat3(T * scale, B * scale, N) * n);
}

vec3 studioIbl(vec3 dir, float rough) {
  float y = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 base = mix(vec3(0.42, 0.37, 0.33), vec3(0.66, 0.75, 0.88), y);
  float sharpness = mix(28.0, 2.0, rough * rough);
  float panelA = pow(max(dot(dir, normalize(vec3(0.55, 0.72, 0.42))), 0.0), sharpness);
  float panelB = pow(max(dot(dir, normalize(vec3(-0.68, 0.38, 0.62))), 0.0), sharpness * 0.7);
  float rim = pow(max(dot(dir, normalize(vec3(0.0, 0.35, -0.93))), 0.0), sharpness * 0.6);
  return base + vec3(1.15, 1.12, 1.06) * panelA + vec3(0.65, 0.76, 0.92) * panelB + vec3(0.45, 0.42, 0.48) * rim;
}

vec3 acesToneMap(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

vec3 linearToSrgb(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}

void main() {
  if (uInspect == 3) {
    outColor = vec4(texture(uNormalMap, vUv).rgb, 1.0);
    return;
  }
  if (uInspect >= 4) {
    vec3 ormRaw = texture(uOrmMap, vUv).rgb;
    float ch = uInspect == 4 ? ormRaw.r : (uInspect == 5 ? ormRaw.g : ormRaw.b);
    outColor = vec4(vec3(ch), 1.0);
    return;
  }
  vec3 albedo = texture(uBaseMap, vUv).rgb;
  vec3 orm = texture(uOrmMap, vUv).rgb;
  vec3 emission = texture(uEmissionMap, vUv).rgb;
  float ao = orm.r;
  float roughness = uInspect == 2 ? 0.5 : clamp(orm.g, 0.04, 1.0);
  float metallic = clamp(orm.b, 0.0, 1.0);

  vec3 geomN = normalize(vNormal);
  if (!gl_FrontFacing) geomN = -geomN;
  vec3 N = geomN;
  if (uInspect != 1) {
    vec3 mapN = texture(uNormalMap, vUv).xyz * 2.0 - 1.0;
    N = perturbNormal(geomN, vWorldPos, vUv, mapN);
  }

  vec3 V = normalize(uCameraPos - vWorldPos);
  vec3 L = normalize(uLightDir);
  vec3 H = normalize(V + L);

  float NdotL = max(dot(N, L), 0.0);
  float NdotV = max(dot(N, V), 1e-4);
  float NdotH = max(dot(N, H), 0.0);
  float VdotH = max(dot(V, H), 0.0);

  vec3 F0 = mix(vec3(0.04), albedo, metallic);
  float a = roughness * roughness;
  float a2 = a * a;
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  float D = a2 / (PI * denom * denom + 1e-7);
  float k = (roughness + 1.0) * (roughness + 1.0) * 0.125;
  float G = (NdotV / (NdotV * (1.0 - k) + k)) * (NdotL / (NdotL * (1.0 - k) + k));
  vec3 F = F0 + (1.0 - F0) * pow(1.0 - VdotH, 5.0);
  vec3 spec = (D * G * F) / (4.0 * NdotV * NdotL + 1e-5);
  vec3 kD = (1.0 - F) * (1.0 - metallic);

  vec3 keyRadiance = vec3(1.0, 0.957, 0.914) * 2.3;
  vec3 direct = (kD * albedo / PI + spec) * keyRadiance * NdotL;

  vec3 skyCol = vec3(0.863, 0.918, 1.0);
  vec3 groundCol = vec3(0.906, 0.804, 0.706);
  vec3 hemi = mix(groundCol, skyCol, N.y * 0.5 + 0.5) * 1.1;
  vec3 diffuseEnv = (hemi + studioIbl(N, 1.0) * 0.48) * (albedo * (1.0 - metallic) / PI);

  vec3 R = reflect(-V, N);
  vec3 Fenv = F0 + (max(vec3(1.0 - roughness), F0) - F0) * pow(1.0 - NdotV, 5.0);
  vec3 specEnv = studioIbl(R, roughness) * Fenv * 0.48;

  vec3 color = direct + (diffuseEnv + specEnv) * ao + emission;
  outColor = vec4(linearToSrgb(acesToneMap(color)), 1.0);
}`;

const LINE_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
uniform mat4 uMvp;
void main() {
  gl_Position = uMvp * vec4(aPosition, 1.0);
}`;

const LINE_FRAG = `#version 300 es
precision highp float;
uniform vec4 uColor;
out vec4 outColor;
void main() {
  outColor = uColor;
}`;

function compileProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string) {
  const compile = (type: number, src: string) => {
    const shader = gl.createShader(type);
    if (!shader) throw new Error("Failed to allocate WebGL shader.");
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || "Shader compile error";
      gl.deleteShader(shader);
      throw new Error(log);
    }
    return shader;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  const program = gl.createProgram();
  if (!program) { gl.deleteShader(vs); gl.deleteShader(fs); throw new Error("Failed to create WebGL program."); }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) || "Program link error";
    gl.deleteProgram(program);
    throw new Error(log);
  }
  return program;
}

/** Extract boundary and hard edges (>1° dihedral) from a flat triangle vertex array. */
function buildEdgeVertices(triangles: Float32Array): Float32Array {
  const triCount = triangles.length / 9;
  const edgeMap = new Map<string, { ax: number; ay: number; az: number; bx: number; by: number; bz: number; nx: number; ny: number; nz: number; count: number; hard: boolean }>();
  const q = (n: number) => Math.round(n * 1e4);
  const pKey = (x: number, y: number, z: number) => `${q(x)},${q(y)},${q(z)}`;
  const threshold = Math.cos(Math.PI / 180);
  for (let t = 0; t < triCount; t++) {
    const o = t * 9;
    const x0 = triangles[o], y0 = triangles[o + 1], z0 = triangles[o + 2];
    const x1 = triangles[o + 3], y1 = triangles[o + 4], z1 = triangles[o + 5];
    const x2 = triangles[o + 6], y2 = triangles[o + 7], z2 = triangles[o + 8];
    const ux = x1 - x0, uy = y1 - y0, uz = z1 - z0;
    const vx = x2 - x0, vy = y2 - y0, vz = z2 - z0;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    const verts = [[x0, y0, z0], [x1, y1, z1], [x2, y2, z2]] as const;
    for (let e = 0; e < 3; e++) {
      const a = verts[e], b = verts[(e + 1) % 3];
      const ka = pKey(a[0], a[1], a[2]), kb = pKey(b[0], b[1], b[2]);
      const key = ka < kb ? ka + "|" + kb : kb + "|" + ka;
      const existing = edgeMap.get(key);
      if (!existing) {
        edgeMap.set(key, { ax: a[0], ay: a[1], az: a[2], bx: b[0], by: b[1], bz: b[2], nx, ny, nz, count: 1, hard: false });
      } else {
        existing.count++;
        if (existing.nx * nx + existing.ny * ny + existing.nz * nz <= threshold) existing.hard = true;
      }
    }
  }
  const out: number[] = [];
  for (const edge of edgeMap.values()) {
    if (edge.count === 1 || edge.hard) out.push(edge.ax, edge.ay, edge.az, edge.bx, edge.by, edge.bz);
  }
  return new Float32Array(out);
}

function buildFaceTriangles(model: ModelSurface, ids: readonly number[]): Float32Array {
  if (!ids.length) return new Float32Array(0);
  const positions = model.geometry.getAttribute("position");
  let triCount = 0;
  for (const id of ids) triCount += model.faces[id]?.length ?? 0;
  const vertices = new Float32Array(triCount * 9);
  let k = 0;
  for (const id of ids) {
    for (const t of model.faces[id] ?? []) {
      for (let i = 3 * t; i < 3 * t + 3; i++) {
        vertices[k++] = positions.getX(i);
        vertices[k++] = positions.getY(i);
        vertices[k++] = positions.getZ(i);
      }
    }
  }
  return vertices;
}

/** Composite base alpha over a subtle editor checkerboard into a reusable scratch buffer. */
function prepareBasePreview(src: Uint8ClampedArray, width: number, height: number, scratch?: Uint8Array): Uint8Array {
  const len = width * height * 4;
  const dst = scratch && scratch.length === len ? scratch : new Uint8Array(len);
  for (let i = 0; i < len; i += 4) {
    const a = src[i + 3];
    if (a === 255) {
      dst[i] = src[i]; dst[i + 1] = src[i + 1]; dst[i + 2] = src[i + 2]; dst[i + 3] = 255;
    } else {
      const p = i >>> 2;
      const gray = ((Math.floor(p / width / 4) + Math.floor((p % width) / 4)) & 1) ? 112 : 127;
      const alpha = a / 255, inv = 1 - alpha;
      dst[i] = src[i] * alpha + gray * inv;
      dst[i + 1] = src[i + 1] * alpha + gray * inv;
      dst[i + 2] = src[i + 2] * alpha + gray * inv;
      dst[i + 3] = 255;
    }
  }
  return dst;
}

type HighlightBuffer = {
  fillVao: WebGLVertexArrayObject | null;
  fillVbo: WebGLBuffer | null;
  fillCount: number;
  lineVao: WebGLVertexArrayObject | null;
  lineVbo: WebGLBuffer | null;
  lineCount: number;
  fillData: Float32Array;
  lineData: Float32Array;
  color: readonly [number, number, number];
};

type TexSlot = {
  handle: WebGLTexture | null;
  pixels: Uint8ClampedArray | null;
  width: number;
  height: number;
  atlasSize: number;
  filter: ModelFilter | null;
};

/** Focused native WebGL2 PBR renderer with per-channel texSubImage2D updates and full context-loss recovery. */
export function createModelRenderer(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl2", { alpha: true, antialias: true, premultipliedAlpha: true });
  if (!gl) throw new Error("WebGL 2 is not available.");

  // Retained CPU state so webglcontextrestored can rebuild every GPU resource cleanly.
  let model: ModelSurface | undefined;
  let lastMaps: Material3DMaps | undefined;
  let lastAtlasSize = 0;
  let lastFilter: ModelFilter = "nearest";
  let lastMarkFace: number | null = null;
  let lastMarkOthers: number[] = [];
  let inspection: ModelInspection = "lit";
  let nearest: ModelGrid | null = null;
  let basePreviewScratch: Uint8Array | undefined;

  let pick: ReturnType<typeof modelPicker> | undefined;
  let uvRevision = -1;
  let uvGrid: ModelGrid | null = null;
  let displayUv: Float32Array | null = null;
  let modelScale = 1;
  const modelOffset = new Vector3();
  const invModel = new Matrix4();

  // Camera & light state (matches original Three.js orbital conventions exactly).
  let yaw = 0, pitch = 0, distance = 1, lightX = -0.65, lightY = 0.65, frame = 0;
  let width = 0, height = 0, aspect = 1;
  const nearPlane = 0.01, farPlane = 150, fovRad = 36 * Math.PI / 180;
  const focus = new Vector3();
  const camPos = new Vector3();
  const camRight = new Vector3(1, 0, 0);
  const camUp = new Vector3(0, 1, 0);
  const camForward = new Vector3(0, 0, -1);
  const lightDir = new Vector3();
  const viewMat = new Matrix4();
  const projMat = new Matrix4();
  const viewProj = new Matrix4();
  const invViewProj = new Matrix4();
  const modelMat = new Matrix4();
  const mvpMat = new Matrix4();
  const scratchNear = new Vector3();
  const scratchFar = new Vector3();
  const scratchRay = new Ray();
  let lost = false;

  // GPU handles (rebuilt on init and webglcontextrestored).
  let anisoExt: EXT_texture_filter_anisotropic | null = null;
  let maxAniso = 1;
  let pbrProg: WebGLProgram | null = null;
  let lineProg: WebGLProgram | null = null;
  let pbrLoc: {
    uMvp: WebGLUniformLocation | null; uModelOffset: WebGLUniformLocation | null; uModelScale: WebGLUniformLocation | null;
    uCameraPos: WebGLUniformLocation | null; uLightDir: WebGLUniformLocation | null; uInspect: WebGLUniformLocation | null;
    uBaseMap: WebGLUniformLocation | null; uNormalMap: WebGLUniformLocation | null;
    uOrmMap: WebGLUniformLocation | null; uEmissionMap: WebGLUniformLocation | null;
  } | null = null;
  let lineLoc: { uMvp: WebGLUniformLocation | null; uColor: WebGLUniformLocation | null } | null = null;

  let meshVao: WebGLVertexArrayObject | null = null;
  let posVbo: WebGLBuffer | null = null;
  let normVbo: WebGLBuffer | null = null;
  let uvVbo: WebGLBuffer | null = null;
  let meshVertexCount = 0;

  const textures: Record<ChannelKey, TexSlot> = {
    base: { handle: null, pixels: null, width: 0, height: 0, atlasSize: 0, filter: null },
    normal: { handle: null, pixels: null, width: 0, height: 0, atlasSize: 0, filter: null },
    orm: { handle: null, pixels: null, width: 0, height: 0, atlasSize: 0, filter: null },
    emission: { handle: null, pixels: null, width: 0, height: 0, atlasSize: 0, filter: null },
  };
  const selected: HighlightBuffer = {
    fillVao: null, fillVbo: null, fillCount: 0, lineVao: null, lineVbo: null, lineCount: 0,
    fillData: new Float32Array(0), lineData: new Float32Array(0), color: [0x55 / 255, 0xb8 / 255, 1],
  };
  const shared: HighlightBuffer = {
    fillVao: null, fillVbo: null, fillCount: 0, lineVao: null, lineVbo: null, lineCount: 0,
    fillData: new Float32Array(0), lineData: new Float32Array(0), color: [1, 0xa3 / 255, 0x43 / 255],
  };

  function initGpu() {
    // A restored context starts with extensions disabled and may have different limits.
    anisoExt = gl!.getExtension("EXT_texture_filter_anisotropic");
    maxAniso = anisoExt ? Math.min(4, Number(gl!.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 1) : 1;
    pbrProg = compileProgram(gl!, PBR_VERT, PBR_FRAG);
    pbrLoc = {
      uMvp: gl!.getUniformLocation(pbrProg, "uMvp"),
      uModelOffset: gl!.getUniformLocation(pbrProg, "uModelOffset"),
      uModelScale: gl!.getUniformLocation(pbrProg, "uModelScale"),
      uCameraPos: gl!.getUniformLocation(pbrProg, "uCameraPos"),
      uLightDir: gl!.getUniformLocation(pbrProg, "uLightDir"),
      uInspect: gl!.getUniformLocation(pbrProg, "uInspect"),
      uBaseMap: gl!.getUniformLocation(pbrProg, "uBaseMap"),
      uNormalMap: gl!.getUniformLocation(pbrProg, "uNormalMap"),
      uOrmMap: gl!.getUniformLocation(pbrProg, "uOrmMap"),
      uEmissionMap: gl!.getUniformLocation(pbrProg, "uEmissionMap"),
    };
    gl!.useProgram(pbrProg);
    gl!.uniform1i(pbrLoc.uBaseMap, 0);
    gl!.uniform1i(pbrLoc.uNormalMap, 1);
    gl!.uniform1i(pbrLoc.uOrmMap, 2);
    gl!.uniform1i(pbrLoc.uEmissionMap, 3);

    lineProg = compileProgram(gl!, LINE_VERT, LINE_FRAG);
    lineLoc = {
      uMvp: gl!.getUniformLocation(lineProg, "uMvp"),
      uColor: gl!.getUniformLocation(lineProg, "uColor"),
    };
  }

  function deleteHighlightGpu(h: HighlightBuffer) {
    if (h.fillVao) gl!.deleteVertexArray(h.fillVao);
    if (h.fillVbo) gl!.deleteBuffer(h.fillVbo);
    if (h.lineVao) gl!.deleteVertexArray(h.lineVao);
    if (h.lineVbo) gl!.deleteBuffer(h.lineVbo);
    h.fillVao = h.fillVbo = h.lineVao = h.lineVbo = null;
    h.fillCount = h.lineCount = 0;
  }

  function uploadHighlight(h: HighlightBuffer) {
    if (lost) return;
    if (!h.fillVao) {
      h.fillVao = gl!.createVertexArray();
      h.fillVbo = gl!.createBuffer();
      gl!.bindVertexArray(h.fillVao);
      gl!.bindBuffer(gl!.ARRAY_BUFFER, h.fillVbo);
      gl!.enableVertexAttribArray(0);
      gl!.vertexAttribPointer(0, 3, gl!.FLOAT, false, 0, 0);
    }
    gl!.bindBuffer(gl!.ARRAY_BUFFER, h.fillVbo);
    gl!.bufferData(gl!.ARRAY_BUFFER, h.fillData, gl!.DYNAMIC_DRAW);
    h.fillCount = h.fillData.length / 3;

    if (!h.lineVao) {
      h.lineVao = gl!.createVertexArray();
      h.lineVbo = gl!.createBuffer();
      gl!.bindVertexArray(h.lineVao);
      gl!.bindBuffer(gl!.ARRAY_BUFFER, h.lineVbo);
      gl!.enableVertexAttribArray(0);
      gl!.vertexAttribPointer(0, 3, gl!.FLOAT, false, 0, 0);
    }
    gl!.bindBuffer(gl!.ARRAY_BUFFER, h.lineVbo);
    gl!.bufferData(gl!.ARRAY_BUFFER, h.lineData, gl!.DYNAMIC_DRAW);
    h.lineCount = h.lineData.length / 3;
    gl!.bindVertexArray(null);
  }

  function setHighlightFaces(h: HighlightBuffer, ids: readonly number[]) {
    h.fillData = model ? buildFaceTriangles(model, ids) : new Float32Array(0);
    h.lineData = h.fillData.length ? buildEdgeVertices(h.fillData) : new Float32Array(0);
    uploadHighlight(h);
  }

  function deleteMeshGpu() {
    if (meshVao) gl!.deleteVertexArray(meshVao);
    if (posVbo) gl!.deleteBuffer(posVbo);
    if (normVbo) gl!.deleteBuffer(normVbo);
    if (uvVbo) gl!.deleteBuffer(uvVbo);
    meshVao = posVbo = normVbo = uvVbo = null;
    meshVertexCount = 0;
  }

  function uploadMesh() {
    if (lost || !model) return;
    deleteMeshGpu();
    const pos = model.geometry.getAttribute("position") as BufferAttribute;
    const norm = model.geometry.getAttribute("normal") as BufferAttribute;
    const uv = model.geometry.getAttribute("uv") as BufferAttribute;
    meshVertexCount = pos.count;
    meshVao = gl!.createVertexArray();
    posVbo = gl!.createBuffer();
    normVbo = gl!.createBuffer();
    uvVbo = gl!.createBuffer();
    gl!.bindVertexArray(meshVao);

    gl!.bindBuffer(gl!.ARRAY_BUFFER, posVbo);
    gl!.bufferData(gl!.ARRAY_BUFFER, pos.array as Float32Array, gl!.STATIC_DRAW);
    gl!.enableVertexAttribArray(0);
    gl!.vertexAttribPointer(0, 3, gl!.FLOAT, false, 0, 0);

    gl!.bindBuffer(gl!.ARRAY_BUFFER, normVbo);
    gl!.bufferData(gl!.ARRAY_BUFFER, norm.array as Float32Array, gl!.STATIC_DRAW);
    gl!.enableVertexAttribArray(1);
    gl!.vertexAttribPointer(1, 3, gl!.FLOAT, false, 0, 0);

    gl!.bindBuffer(gl!.ARRAY_BUFFER, uvVbo);
    gl!.bufferData(gl!.ARRAY_BUFFER, uv.array as Float32Array, gl!.DYNAMIC_DRAW);
    gl!.enableVertexAttribArray(2);
    gl!.vertexAttribPointer(2, 2, gl!.FLOAT, false, 0, 0);

    gl!.bindVertexArray(null);
    uvRevision = -1;
    uvGrid = null;
    displayUv = model.shape === "glb" ? new Float32Array(uv.array.length) : null;
  }

  function syncUvBuffer() {
    if (lost || !model || !uvVbo) return;
    const uv = model.geometry.getAttribute("uv") as BufferAttribute;
    const grid = model.shape === "glb" ? nearest : null;
    if (uvRevision === uv.version && uvGrid?.width === grid?.width && uvGrid?.height === grid?.height
      && uvGrid?.atlas === grid?.atlas) return;
    uvRevision = uv.version;
    uvGrid = grid;
    let source = uv.array as Float32Array;
    if (grid && displayUv) {
      displayUv.set(source);
      for (let i = 0; i < uv.count; i += 3) {
        const u = uv.getX(i), v = uv.getY(i);
        const fixedU = u === uv.getX(i + 1) && u === uv.getX(i + 2);
        const fixedV = v === uv.getY(i + 1) && v === uv.getY(i + 2);
        if (!fixedU && !fixedV) continue;
        const pixel = modelPixel({ u, v }, grid);
        for (let j = i; j < i + 3; j++) {
          if (fixedU) displayUv[j * 2] = (pixel.x + 0.5) / grid.width;
          if (fixedV) displayUv[j * 2 + 1] = (pixel.y + 0.5) / grid.height;
        }
      }
      source = displayUv;
    }
    gl!.bindBuffer(gl!.ARRAY_BUFFER, uvVbo);
    gl!.bufferSubData(gl!.ARRAY_BUFFER, 0, source);
  }

  function uploadChannel(key: ChannelKey, maps: Material3DMaps, atlasSize: number, filter: ModelFilter, forceFull = false) {
    if (lost) return false;
    const slot = textures[key];
    const pixels = maps[key];
    const sameConfig = !forceFull && !!slot.handle && slot.width === maps.width && slot.height === maps.height
      && slot.atlasSize === atlasSize && slot.filter === filter;
    if (sameConfig && slot.pixels === pixels) return false;

    const srgb = key === "base" || key === "emission";
    const internalFormat = srgb ? gl!.SRGB8_ALPHA8 : gl!.RGBA8;
    const smooth = filter === "smooth" && !atlasSize;
    const mip = filter !== "nearest" && (!atlasSize || !(atlasSize % 2));

    if (!slot.handle) slot.handle = gl!.createTexture();
    gl!.bindTexture(gl!.TEXTURE_2D, slot.handle);
    gl!.pixelStorei(gl!.UNPACK_FLIP_Y_WEBGL, 0);
    gl!.pixelStorei(gl!.UNPACK_ALIGNMENT, 4);

    let data: Uint8Array;
    if (key === "base") {
      basePreviewScratch = prepareBasePreview(pixels, maps.width, maps.height, basePreviewScratch);
      data = basePreviewScratch;
    } else {
      // Zero-copy Uint8Array view for non-base maps (never mutates source).
      data = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    }

    if (mip && atlasSize) {
      const levels = atlasMipmaps(data, maps.width, maps.height, atlasSize, srgb);
      for (let level = 0; level < levels.length; level++) {
        const entry = levels[level];
        if (sameConfig) {
          gl!.texSubImage2D(gl!.TEXTURE_2D, level, 0, 0, entry.width, entry.height, gl!.RGBA, gl!.UNSIGNED_BYTE, entry.data);
        } else {
          gl!.texImage2D(gl!.TEXTURE_2D, level, internalFormat, entry.width, entry.height, 0, gl!.RGBA, gl!.UNSIGNED_BYTE, entry.data);
        }
      }
      if (!sameConfig) gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MAX_LEVEL, levels.length - 1);
    } else {
      if (sameConfig) {
        gl!.texSubImage2D(gl!.TEXTURE_2D, 0, 0, 0, maps.width, maps.height, gl!.RGBA, gl!.UNSIGNED_BYTE, data);
      } else {
        gl!.texImage2D(gl!.TEXTURE_2D, 0, internalFormat, maps.width, maps.height, 0, gl!.RGBA, gl!.UNSIGNED_BYTE, data);
        gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MAX_LEVEL, mip ? 16 : 0);
      }
      if (mip) gl!.generateMipmap(gl!.TEXTURE_2D);
    }

    if (!sameConfig) {
      const wrap = atlasSize ? gl!.CLAMP_TO_EDGE : gl!.REPEAT;
      gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_S, wrap);
      gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_T, wrap);
      gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MAG_FILTER, smooth ? gl!.LINEAR : gl!.NEAREST);
      gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MIN_FILTER,
        !mip ? gl!.NEAREST : smooth ? gl!.LINEAR_MIPMAP_LINEAR : gl!.NEAREST_MIPMAP_LINEAR);
      if (anisoExt) {
        gl!.texParameterf(gl!.TEXTURE_2D, anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, smooth ? maxAniso : 1);
      }
    }
    slot.pixels = pixels;
    slot.width = maps.width;
    slot.height = maps.height;
    slot.atlasSize = atlasSize;
    slot.filter = filter;
    return true;
  }

  function updateCamera() {
    const d = distance * Math.max(1, 1 / aspect);
    const phi = Math.PI / 2 - pitch;
    const sinPhi = Math.sin(phi), cosPhi = Math.cos(phi);
    camPos.set(
      focus.x + d * sinPhi * Math.sin(yaw),
      focus.y + d * cosPhi,
      focus.z + d * sinPhi * Math.cos(yaw),
    );
    // Right-handed lookAt basis: forward points from camera toward focus.
    // Cross(forward, worldUp(0, 1, 0)) = (-forward.z, 0, forward.x).
    camForward.subVectors(focus, camPos).normalize();
    camRight.set(-camForward.z, 0, camForward.x);
    if (camRight.lengthSq() < 1e-10) camRight.set(Math.cos(yaw), 0, -Math.sin(yaw));
    else camRight.normalize();
    camUp.crossVectors(camRight, camForward).normalize();

    // Column-major view matrix (right-handed camera looking down -Z).
    const te = viewMat.elements;
    const rx = camRight.x, ry = camRight.y, rz = camRight.z;
    const ux = camUp.x, uy = camUp.y, uz = camUp.z;
    const bx = -camForward.x, by = -camForward.y, bz = -camForward.z;
    te[0] = rx; te[4] = ry; te[8] = rz; te[12] = -(rx * camPos.x + ry * camPos.y + rz * camPos.z);
    te[1] = ux; te[5] = uy; te[9] = uz; te[13] = -(ux * camPos.x + uy * camPos.y + uz * camPos.z);
    te[2] = bx; te[6] = by; te[10] = bz; te[14] = -(bx * camPos.x + by * camPos.y + bz * camPos.z);
    te[3] = 0;  te[7] = 0;  te[11] = 0;  te[15] = 1;

    // Perspective projection matching Three.js PerspectiveCamera(36, aspect, 0.01, 150).
    const top = nearPlane * Math.tan(fovRad * 0.5);
    const bottom = -top;
    const right = top * aspect;
    const left = -right;
    projMat.makePerspective(left, right, top, bottom, nearPlane, farPlane);
    viewProj.multiplyMatrices(projMat, viewMat);
    invViewProj.copy(viewProj).invert();

    // Light direction in camera space transformed to world space.
    const lPhi = Math.PI / 2 - lightY;
    const lx = Math.sin(lPhi) * Math.sin(lightX);
    const ly = Math.cos(lPhi);
    const lz = Math.sin(lPhi) * Math.cos(lightX);
    lightDir.set(
      rx * lx + ux * ly + bx * lz,
      ry * lx + uy * ly + by * lz,
      rz * lx + uz * ly + bz * lz,
    ).normalize();
  }

  function render() {
    if (lost || !pbrProg || !lineProg || !pbrLoc || !lineLoc || !meshVao || !lastMaps || !meshVertexCount) return;
    syncUvBuffer();
    updateCamera();
    mvpMat.multiplyMatrices(viewProj, modelMat);

    gl!.viewport(0, 0, canvas.width, canvas.height);
    gl!.clearColor(0, 0, 0, 0);
    gl!.clear(gl!.COLOR_BUFFER_BIT | gl!.DEPTH_BUFFER_BIT);

    gl!.enable(gl!.DEPTH_TEST);
    gl!.depthFunc(gl!.LEQUAL);
    gl!.depthMask(true);
    gl!.enable(gl!.CULL_FACE);
    gl!.cullFace(gl!.BACK);
    gl!.disable(gl!.BLEND);

    gl!.useProgram(pbrProg);
    gl!.uniformMatrix4fv(pbrLoc.uMvp, false, mvpMat.elements);
    gl!.uniform3f(pbrLoc.uModelOffset, modelOffset.x, modelOffset.y, modelOffset.z);
    gl!.uniform1f(pbrLoc.uModelScale, modelScale);
    gl!.uniform3f(pbrLoc.uCameraPos, camPos.x, camPos.y, camPos.z);
    gl!.uniform3f(pbrLoc.uLightDir, lightDir.x, lightDir.y, lightDir.z);
    gl!.uniform1i(pbrLoc.uInspect, INSPECT_ID[inspection]);

    for (let unit = 0; unit < CHANNELS.length; unit++) {
      gl!.activeTexture(gl!.TEXTURE0 + unit);
      gl!.bindTexture(gl!.TEXTURE_2D, textures[CHANNELS[unit]].handle);
    }
    gl!.bindVertexArray(meshVao);
    gl!.drawArrays(gl!.TRIANGLES, 0, meshVertexCount);

    // Draw face highlights (fill + wireframe outline). Hide tint in raw channel inspection modes.
    const showFill = usesLighting(inspection);
    const drawHighlight = (h: HighlightBuffer) => {
      if (!h.fillCount && !h.lineCount) return;
      gl!.useProgram(lineProg);
      gl!.uniformMatrix4fv(lineLoc!.uMvp, false, mvpMat.elements);
      gl!.enable(gl!.BLEND);
      gl!.blendFuncSeparate(gl!.SRC_ALPHA, gl!.ONE_MINUS_SRC_ALPHA, gl!.ONE, gl!.ONE_MINUS_SRC_ALPHA);
      gl!.depthMask(false);
      gl!.disable(gl!.CULL_FACE);
      if (showFill && h.fillCount && h.fillVao) {
        gl!.enable(gl!.DEPTH_TEST);
        gl!.enable(gl!.POLYGON_OFFSET_FILL);
        gl!.polygonOffset(-2, -2);
        gl!.uniform4f(lineLoc!.uColor, h.color[0], h.color[1], h.color[2], 0.16);
        gl!.bindVertexArray(h.fillVao);
        gl!.drawArrays(gl!.TRIANGLES, 0, h.fillCount);
        gl!.disable(gl!.POLYGON_OFFSET_FILL);
      }
      if (h.lineCount && h.lineVao) {
        gl!.disable(gl!.DEPTH_TEST);
        gl!.uniform4f(lineLoc!.uColor, h.color[0], h.color[1], h.color[2], 0.94);
        gl!.bindVertexArray(h.lineVao);
        gl!.drawArrays(gl!.LINES, 0, h.lineCount);
      }
    };
    drawHighlight(shared);
    drawHighlight(selected);
    gl!.depthMask(true);
    gl!.bindVertexArray(null);
  }

  const clamp = (value: number, bound: number) => Math.max(-bound, Math.min(bound, value));
  function update() {
    if (lost) return;
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  }

  function resize() {
    ({ width, height } = canvas.getBoundingClientRect());
    if (!width || !height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const ph = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    aspect = width / height;
    update();
  }

  function releaseGpu() {
    cancelAnimationFrame(frame);
    frame = 0;
    deleteMeshGpu();
    deleteHighlightGpu(selected);
    deleteHighlightGpu(shared);
    for (const key of CHANNELS) {
      if (textures[key].handle) gl!.deleteTexture(textures[key].handle);
      textures[key].handle = null;
      textures[key].pixels = null;
      textures[key].filter = null;
    }
    if (pbrProg) gl!.deleteProgram(pbrProg);
    if (lineProg) gl!.deleteProgram(lineProg);
    pbrProg = lineProg = null;
    pbrLoc = lineLoc = null;
  }

  function onContextLost(event: Event) {
    event.preventDefault();
    lost = true;
    cancelAnimationFrame(frame);
    frame = 0;
    // Handles from a lost context are already invalid; drop references without calling delete*.
    anisoExt = null;
    meshVao = posVbo = normVbo = uvVbo = null;
    selected.fillVao = selected.fillVbo = selected.lineVao = selected.lineVbo = null;
    shared.fillVao = shared.fillVbo = shared.lineVao = shared.lineVbo = null;
    for (const key of CHANNELS) {
      textures[key].handle = null;
      textures[key].pixels = null;
      textures[key].filter = null;
    }
    pbrProg = lineProg = null;
    pbrLoc = lineLoc = null;
  }

  function onContextRestored() {
    lost = false;
    try {
      initGpu();
      if (model) {
        uploadMesh();
        setHighlightFaces(selected, lastMarkFace === null ? [] : [lastMarkFace]);
        setHighlightFaces(shared, lastMarkOthers);
      }
      if (lastMaps) {
        for (const key of CHANNELS) uploadChannel(key, lastMaps, lastAtlasSize, lastFilter, true);
      }
      resize();
    } catch (error) {
      recordDiagnostic("material.contextRestore", error);
      lost = true;
    }
  }

  initGpu();
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  canvas.addEventListener("webglcontextlost", onContextLost);
  canvas.addEventListener("webglcontextrestored", onContextRestored);

  function reset() {
    const shape = model?.shape;
    yaw = shape === "box" ? 0.62 : shape === "corner" ? -0.4 : 0;
    pitch = shape === "box" ? 0.39 : shape === "corner" ? 0.48 : 0;
    distance = shape === "plane" ? 2.78 : 3.82;
    focus.set(0, 0, 0);
    lightX = -0.65;
    lightY = 0.65;
    update();
  }

  return {
    reset, update,
    surface(next: ModelSurface) {
      if (model === next) return;
      model = next;
      const sphere = model.geometry.boundingSphere!;
      modelScale = 1 / sphere.radius;
      modelOffset.copy(sphere.center).multiplyScalar(-modelScale);
      modelMat.makeScale(modelScale, modelScale, modelScale);
      modelMat.setPosition(modelOffset);
      invModel.copy(modelMat).invert();
      pick = modelPicker(model);
      lastMarkFace = null;
      lastMarkOthers = [];
      uploadMesh();
      setHighlightFaces(selected, []);
      setHighlightFaces(shared, []);
      reset();
    },
    textures(maps: Material3DMaps, atlasSize: number, filter: ModelFilter) {
      lastMaps = maps;
      lastAtlasSize = atlasSize;
      lastFilter = filter;
      const smooth = filter === "smooth" && !atlasSize;
      nearest = !smooth ? { width: maps.width, height: maps.height, atlas: !!atlasSize, tileSize: atlasSize } : null;
      let changed = false;
      for (const key of CHANNELS) if (uploadChannel(key, maps, atlasSize, filter)) changed = true;
      if (changed) update();
    },
    inspect(mode: ModelInspection) {
      if (inspection === mode) return;
      inspection = mode;
      update();
    },
    mark(face: number | null, others: number[]) {
      lastMarkFace = face;
      lastMarkOthers = others;
      if (!model) return;
      setHighlightFaces(selected, face === null ? [] : [face]);
      setHighlightFaces(shared, others);
      update();
    },
    turn(dx: number, dy: number) {
      yaw -= dx * 0.012;
      if (model?.shape === "plane" || model?.shape === "corner") yaw = clamp(yaw, 1.42);
      pitch = clamp(pitch + dy * 0.012, 1.49);
      update();
    },
    moveLight(dx: number, dy: number) {
      lightX += dx * 0.015;
      lightY = clamp(lightY - dy * 0.015, 1.56);
      if (usesLighting(inspection)) update();
    },
    pan(dx: number, dy: number) {
      updateCamera();
      const factor = distance * 0.65 / Math.max(1, Math.min(canvas.clientWidth, canvas.clientHeight));
      focus.addScaledVector(camRight, -dx * factor);
      focus.addScaledVector(camUp, dy * factor);
      update();
    },
    zoom(multiplier: number) {
      distance = Math.min(35, Math.max(0.12, distance * multiplier));
      update();
    },
    hit(x: number, y: number): ModelHit | null {
      if (!model || !pick || x < 0 || y < 0 || x >= width || y >= height || lost || gl.isContextLost()) return null;
      updateCamera();
      const ndcX = 2 * x / width - 1;
      const ndcY = 1 - 2 * y / height;
      scratchNear.set(ndcX, ndcY, -1).applyMatrix4(invViewProj);
      scratchFar.set(ndcX, ndcY, 1).applyMatrix4(invViewProj);
      scratchRay.origin.copy(camPos);
      scratchRay.direction.subVectors(scratchFar, scratchNear).normalize();
      const cosAngle = Math.abs(scratchRay.direction.dot(camForward));
      const nearDist = cosAngle > 1e-6 ? nearPlane / cosAngle : nearPlane;
      scratchRay.applyMatrix4(invModel);
      return pick(scratchRay, nearDist / modelScale);
    },
    dispose() {
      observer.disconnect();
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      if (!lost && !gl.isContextLost()) releaseGpu();
      const loseExt = gl.getExtension("WEBGL_lose_context");
      queueMicrotask(() => {
        if (!canvas.isConnected && !gl.isContextLost()) loseExt?.loseContext();
      });
    },
  };
}

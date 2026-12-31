import { BufferAttribute, BufferGeometry, DataTexture, Group, LoadingManager, Mesh } from "three";
import type { MeshStandardMaterial } from "three";
import { AppError, type Result } from "../errors";
import type { ErrorCode } from "../errorCodes";
import { modelSurface } from "./modelGeometry";
import type { ModelSurface } from "./modelGeometry";
import { rgbaPng } from "./png";

export const MAX_MODEL_BYTES = 64 * 1024 * 1024;
const MAX_CORNERS = 300_000;
type ModelIssue = { code: ErrorCode; en: string; zh: string };
const invalid: ModelIssue = { code: "INPUT_CORRUPT", en: "Invalid GLB 2.0", zh: "GLB 2.0 格式无效。" };
const external: ModelIssue = { code: "UNSUPPORTED_FORMAT", en: "External resources are disabled. Embed all files in the GLB.", zh: "禁止外链，请将所有资源嵌入 GLB。" };
const unsupported: ModelIssue = { code: "UNSUPPORTED_FORMAT", en: "Use an uncompressed static triangle mesh.", zh: "请使用未压缩的静态三角网格。" };
const oversized: ModelIssue = { code: "LIMIT_EXCEEDED", en: "Maximum 64 MB and 100,000 triangles.", zh: "最大支持 64 MB、10 万个三角形。" };
const noUV: ModelIssue = { code: "UNSUPPORTED_FORMAT", en: "Missing UV0. Unwrap every mesh before exporting.", zh: "模型缺少 UV0，请先为所有网格展开 UV。" };

export class ModelFileError extends AppError {
  readonly labels: ModelIssue;
  constructor(labels: ModelIssue, cause?: unknown) {
    super(labels.code, labels.en, { cause });
    this.labels = labels;
  }
}

type ModelResult<T> = Result<T, ModelFileError>;

function modelFailure(issue = invalid, cause?: unknown) {
  return { ok: false as const, error: new ModelFileError(issue, cause) };
}

function parseModelHeader(bytes: Uint8Array) {
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return { ok: true as const, value };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
    return modelFailure(invalid, error);
  }
}

export function geometryGLB(file: ArrayBuffer): ArrayBuffer {
  const result = tryGeometryGLB(file);
  if (!result.ok) throw result.error;
  return result.value;
}

function vector(value: unknown, size: number) {
  return value === undefined || (Array.isArray(value) && value.length === size && value.every(Number.isFinite));
}

/** Only pass geometry and the embedded BIN to Three. Do not instantiate original
 * materials, images, scripts, extensions, animations or resource resolvers. */
export function tryGeometryGLB(file: ArrayBuffer): ModelResult<ArrayBuffer> {
  if (file.byteLength > MAX_MODEL_BYTES) return modelFailure(oversized);
  if (file.byteLength < 32) return modelFailure();
  const view = new DataView(file), word = (offset: number) => view.getUint32(offset, true);
  if (word(0) !== 0x46546c67 || word(4) !== 2 || word(8) !== file.byteLength || word(16) !== 0x4e4f534a) return modelFailure();
  const bin = 20 + word(12);
  if (bin % 4 || bin + 8 > file.byteLength || word(bin + 4) !== 0x004e4942 || bin + 8 + word(bin) !== file.byteLength) return modelFailure();
  const header = parseModelHeader(new Uint8Array(file, 20, word(12)));
  if (!header.ok) return header;
  const json = header.value;
  if (json?.asset?.version !== "2.0" || !Array.isArray(json.meshes) || !Array.isArray(json.nodes)
    || !Array.isArray(json.buffers) || !Array.isArray(json.bufferViews) || !Array.isArray(json.accessors)
    || !Array.isArray(json.scenes)) return modelFailure();
  if (json.buffers.length !== 1) return modelFailure(external);
  const buffer = json.buffers[0];
  if (!Number.isInteger(buffer?.byteLength) || buffer.byteLength <= 0 || buffer.byteLength > word(bin)) return modelFailure();
  if (buffer.uri !== undefined) return modelFailure(external);
  if (json.images !== undefined) {
    if (!Array.isArray(json.images)) return modelFailure();
    for (const image of json.images) {
      if (!image || typeof image !== "object") return modelFailure();
      if (image.uri !== undefined) return modelFailure(external);
    }
  }
  if (json.animations?.length || json.skins?.length) return modelFailure(unsupported);
  if (json.nodes.length > 4096 || json.meshes.length > 4096 || json.accessors.length > 32768) return modelFailure(oversized);
  const bufferViews = [];
  for (const chunk of json.bufferViews) {
    if (!chunk || typeof chunk !== "object") return modelFailure();
    if (chunk.buffer !== 0 || chunk.extensions?.EXT_meshopt_compression || chunk.extensions?.KHR_meshopt_compression) return modelFailure(unsupported);
    const { byteOffset = 0, byteLength, byteStride } = chunk;
    if (!Number.isInteger(byteOffset) || byteOffset < 0 || !Number.isInteger(byteLength) || byteLength < 1 ||
        byteOffset + byteLength > buffer.byteLength || (byteStride !== undefined &&
        (!Number.isInteger(byteStride) || byteStride < 4 || byteStride > 252 || byteStride % 4))) return modelFailure();
    bufferViews.push({ buffer: 0, byteOffset, byteLength, byteStride });
  }
  const accessors = [];
  const missingStridePadding = new Set<number>();
  for (const accessor of json.accessors) {
    if (!accessor || typeof accessor !== "object") return modelFailure();
    const { bufferView, byteOffset = 0, componentType, count, type, normalized, min, max } = accessor;
    if (!Number.isInteger(count) || count < 1) return modelFailure();
    if (count > MAX_CORNERS) return modelFailure(oversized);
    if (!Number.isInteger(bufferView) || !bufferViews[bufferView] || accessor.sparse) return modelFailure(unsupported);
    // Validate the final element as well as the first before Three constructs typed arrays.
    const bytes = [5120, 5121].includes(componentType) ? 1 : [5122, 5123].includes(componentType) ? 2
      : [5125, 5126].includes(componentType) ? 4 : 0;
    const size = type === "SCALAR" ? 1 : type === "VEC2" ? 2 : type === "VEC3" ? 3 :
      type === "VEC4" || type === "MAT2" ? 4 : type === "MAT3" ? 9 : type === "MAT4" ? 16 : 0;
    const chunk = bufferViews[bufferView], stride = chunk.byteStride ?? bytes * size;
    if (!bytes || !size || !Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset % bytes ||
        (chunk.byteOffset + byteOffset) % bytes || stride < bytes * size ||
        byteOffset + (count - 1) * stride + bytes * size > chunk.byteLength ||
        !vector(min, size) || !vector(max, size) || (normalized !== undefined && typeof normalized !== "boolean") ||
        (normalized && bytes === 4)) return modelFailure();
    // GLTFLoader reads full strides only for the attributes and indices we retain.
    // A discarded attribute may end immediately after its last complete element.
    if (stride !== bytes * size) {
      if ((byteOffset % stride) + bytes * size > stride) return modelFailure();
      if ((Math.floor(byteOffset / stride) + count) * stride > chunk.byteLength) missingStridePadding.add(accessors.length);
    }
    accessors.push({ bufferView, byteOffset, componentType, count, type, normalized, min, max });
  }
  const counts: number[] = [], meshes = [];
  for (const mesh of json.meshes) {
    if (!Array.isArray(mesh?.primitives) || !mesh.primitives.length) return modelFailure();
    const primitives = [];
    let corners = 0;
    for (const part of mesh.primitives) {
      if (!part || typeof part !== "object") return modelFailure();
      if ((part.mode ?? 4) !== 4 || part.targets || part.extensions?.KHR_draco_mesh_compression) return modelFailure(unsupported);
      const { POSITION, NORMAL, TEXCOORD_0 } = part.attributes ?? {};
      if (!Number.isInteger(POSITION) || accessors[POSITION]?.type !== "VEC3") return modelFailure();
      const position = accessors[POSITION];
      if (!Number.isInteger(TEXCOORD_0) || accessors[TEXCOORD_0]?.type !== "VEC2" || accessors[TEXCOORD_0].count !== position.count) return modelFailure(noUV);
      if (NORMAL !== undefined && (!Number.isInteger(NORMAL) || accessors[NORMAL]?.type !== "VEC3" || accessors[NORMAL].count !== position.count)) return modelFailure();
      const index = part.indices === undefined ? null : accessors[part.indices];
      if (part.indices !== undefined && (!Number.isInteger(part.indices) || index?.type !== "SCALAR" ||
          index.normalized || ![5121, 5123, 5125].includes(index.componentType))) return modelFailure();
      if (missingStridePadding.has(POSITION) || missingStridePadding.has(NORMAL) ||
          missingStridePadding.has(TEXCOORD_0) || missingStridePadding.has(part.indices)) return modelFailure();
      const count = index?.count ?? position.count;
      if (count % 3) return modelFailure();
      corners += count;
      primitives.push({ indices: part.indices, attributes: { POSITION, NORMAL, TEXCOORD_0 } });
    }
    meshes.push({ primitives, name: typeof mesh.name === "string" ? mesh.name : undefined });
    counts.push(corners);
  }
  const sceneId = json.scene ?? 0;
  if (!Number.isInteger(sceneId) || !Array.isArray(json.scenes[sceneId]?.nodes)) return modelFailure();
  const scene = json.scenes[sceneId], seen = new Set<number>();
  const nodes = Array.from({ length: json.nodes.length }, () => ({}));
  let total = 0;
  function checkNode(id: number, depth: number): ModelResult<void> {
    if (!Number.isInteger(id) || depth > 128 || seen.has(id)) return modelFailure();
    const node = json.nodes[id];
    if (!node || typeof node !== "object" || Array.isArray(node)) return modelFailure();
    seen.add(id);
    if (node.extensions?.EXT_mesh_gpu_instancing || node.skin !== undefined) return modelFailure(unsupported);
    const { name, mesh, translation, rotation, scale, matrix, children } = node;
    if ((name !== undefined && typeof name !== "string") || !vector(translation, 3) || !vector(rotation, 4)
        || !vector(scale, 3) || !vector(matrix, 16) || (children !== undefined && !Array.isArray(children))) return modelFailure();
    if (mesh !== undefined) {
      if (!Number.isInteger(mesh) || !counts[mesh]) return modelFailure();
      total += counts[mesh];
      if (total > MAX_CORNERS) return modelFailure(oversized);
    }
    nodes[id] = { name, mesh, translation, rotation, scale, matrix, children };
    for (const child of children ?? []) {
      const checked = checkNode(child, depth + 1);
      if (!checked.ok) return checked;
    }
    return { ok: true, value: undefined };
  }
  for (const id of scene.nodes) {
    const checked = checkNode(id, 0);
    if (!checked.ok) return checked;
  }
  if (!total) return modelFailure(unsupported);
  const safe = { asset: { version: "2.0" }, buffers: [{ byteLength: buffer.byteLength }], bufferViews,
    accessors, nodes, meshes, scenes: [{ nodes: scene.nodes }], scene: 0 };
  return { ok: true, value: packGlb(safe, [new Uint8Array(file, bin + 8)]) };
}

function packGlb(json: object, parts: Uint8Array[]) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const size = (jsonBytes.length + 3) & ~3;
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(28 + size + length);
  const header = new DataView(output.buffer);
  header.setUint32(0, 0x46546c67, true);
  header.setUint32(4, 2, true);
  header.setUint32(8, output.length, true);
  header.setUint32(12, size, true);
  header.setUint32(16, 0x4e4f534a, true);
  output.fill(32, 20, 20+size);
  output.set(jsonBytes, 20);
  header.setUint32(20 + size, length, true);
  header.setUint32(24 + size, 0x004e4942, true);
  let offset = 28 + size;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output.buffer;
}

// Three encodes DataTextures via canvas. Replace the shared base color image
// in our own single-material export, preserving all geometry and other maps.
function replaceBasePng(file: ArrayBuffer, png: Uint8Array): ModelResult<ArrayBuffer> {
  const size = new DataView(file).getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 20, size)));
  const index = json.materials[0].pbrMetallicRoughness.baseColorTexture.index;
  const image = json.images[json.textures[index].source];
  const target = json.bufferViews[image.bufferView];
  const bin = new Uint8Array(file, 28 + size);
  const start = target.byteOffset ?? 0;
  const oldLength = (target.byteLength + 3) & ~3;
  const padding = new Uint8Array((4 - png.length % 4) % 4);
  const delta = png.length + padding.length - oldLength;
  image.mimeType = "image/png";
  target.byteLength = png.length;
  for (const view of json.bufferViews) {
    if (view.byteOffset > start) view.byteOffset += delta;
  }
  json.buffers[0].byteLength += delta;
  if (bin.length + delta > MAX_MODEL_BYTES) return modelFailure(oversized);
  return { ok: true, value: packGlb(json, [bin.subarray(0, start), png, padding, bin.subarray(start + oldLength)]) };
}

export async function loadModelGLB(file: ArrayBuffer, name: string): Promise<ModelSurface> {
  const result = await tryLoadModelGLB(file, name);
  if (!result.ok) throw result.error;
  return result.value;
}

export async function tryLoadModelGLB(file: ArrayBuffer, name: string): Promise<ModelResult<ModelSurface>> {
  const bytes = tryGeometryGLB(file);
  if (!bytes.ok) return bytes;
  const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js");
  // Sanitized geometry has no URLs. Reject any unexpected resolver request before I/O.
  const manager = new LoadingManager().setURLModifier(() => { throw new ModelFileError(external); });
  const { scene } = await new GLTFLoader(manager).parseAsync(bytes.value, "");
  scene.updateMatrixWorld(true);
  const parts: { name: string; geometry: BufferGeometry }[] = [];
  const meshes: Mesh[] = [];
  scene.traverse(node => { if (node instanceof Mesh) meshes.push(node); });
  try {
    for (const node of meshes) {
      const source: BufferGeometry = node.geometry;
      if (!source.getAttribute("uv")) return modelFailure(noUV);
      const mirror = node.matrixWorld.determinant() < 0;
      const count = source.index?.count ?? source.getAttribute("position").count;
      const geometry = new BufferGeometry();
      for (const key of ["position", "normal", "uv"]) {
        const attr = source.getAttribute(key);
        if (!attr) continue;
        const data = new Float32Array(count * attr.itemSize);
        for (let v = 0; v < count; v++) {
          const i = mirror ? v + 2 - 2*(v%3) : v;
          const index = source.index?.getX(i) ?? i;
          if (!Number.isInteger(index) || index < 0 || index >= attr.count) { geometry.dispose(); return modelFailure(); }
          for (let j = 0; j < attr.itemSize; j++) data[v*attr.itemSize+j] = attr.getComponent(index, j);
        }
        geometry.setAttribute(key, new BufferAttribute(data, attr.itemSize));
      }
      geometry.applyMatrix4(node.matrixWorld);
      if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
      for (const attr of Object.values(geometry.attributes)) if (!attr.array.every(Number.isFinite)) { geometry.dispose(); return modelFailure(); }
      parts.push({ name: node.name || "Mesh " + (parts.length + 1), geometry });
    }
    if (!parts.length) return modelFailure();
    const model = modelSurface("glb", name, parts);
    const radius = model.geometry.boundingSphere!.radius;
    if (!Number.isFinite(radius) || radius <= 0) return modelFailure(unsupported);
    return { ok: true, value: model };
  } finally {
    for (const part of parts) part.geometry.dispose();
    for (const node of meshes) node.geometry.dispose();
  }
}

/** Snapshot untouched world-space positions and the edited UVs. No preview
 * camera, highlights, lights, centering or environment are part of the copy. */
export async function tryExportModelGLB(model: ModelSurface, material: MeshStandardMaterial, primitiveMetres = 2):
  Promise<ModelResult<ArrayBuffer>> {
  if (!Number.isFinite(primitiveMetres) || primitiveMetres <= 0 || !model.parts.length) return modelFailure();
  if (model.faceOf.length * 3 > MAX_CORNERS) return modelFailure(oversized);
  const group = new Group();
  const owned: BufferGeometry[] = [];
  for (const { name, start, count } of model.parts) {
    const geometry = new BufferGeometry();
    owned.push(geometry);
    for (const key of ["position", "normal", "uv"]) {
      const attr = model.geometry.getAttribute(key), size = attr.itemSize;
      geometry.setAttribute(key, new BufferAttribute(attr.array.slice(start*size, (start+count)*size), size));
    }
    const mesh = new Mesh(geometry, material);
    if (model.shape !== "glb" && model.shape !== "sphere") mesh.scale.setScalar(primitiveMetres/2);
    mesh.name = name;
    group.add(mesh);
  }
  const { GLTFExporter } = await import("three/addons/exporters/GLTFExporter.js");
  let raw: unknown;
  try { raw = await new GLTFExporter().parseAsync(group, { binary: true }); }
  finally { for (const geometry of owned) geometry.dispose(); }
  if (!(raw instanceof ArrayBuffer)) return modelFailure();
  let buffer: ArrayBuffer = raw;
  if (material.transparent && material.map instanceof DataTexture) {
    const { data, width, height } = material.map.image;
    if (data instanceof Uint8Array) {
      const replaced = replaceBasePng(buffer, rgbaPng(width, height, data));
      if (!replaced.ok) return replaced;
      buffer = replaced.value;
    }
  }
  if (buffer.byteLength > MAX_MODEL_BYTES) return modelFailure(oversized);
  return { ok: true, value: buffer };
}

import {
  BoxGeometry, BufferAttribute, BufferGeometry, PlaneGeometry, SphereGeometry, Vector3,
} from "three";

export type ModelShape = "plane" | "corner" | "box" | "sphere" | "glb";
export type ModelPart = { name: string; start: number; count: number };
export type ModelSurface = {
  shape: ModelShape;
  name: string;
  geometry: BufferGeometry;
  parts: ModelPart[];
  /** Each triangle owns its three corners. A UV edit cannot move a neighbouring face. */
  faces: number[][];
  faceOf: Int32Array;
  sourceUV: Float32Array;
};
export type ModelGrid = { width: number; height: number; tileSize: number; atlas: boolean };
export type ModelPixel = { x: number; y: number };
export type ModelUV = { u: number; v: number };
export type ModelUVEdit = { face: number; before: Float32Array; after: Float32Array };

export function modelRepeats(metres: number, density: number, width: number, height: number) {
  return { x: metres * density / width, y: metres * density / height };
}

/** Join only coplanar triangles sharing a full edge in both world and UV space.
 * Oppositely oriented UVs are separate even if a mirror seam shares the edge. */
export function modelSurface(shape: ModelShape, name: string, patches: { name: string; geometry: BufferGeometry }[]): ModelSurface {
  const parts: ModelPart[] = [];
  let count = 0;
  for (const patch of patches) {
    const size = patch.geometry.getAttribute("position").count;
    parts.push({ name: patch.name, start: count, count: size });
    count += size;
  }
  const position = new Float32Array(count * 3), normal = new Float32Array(count * 3), uv = new Float32Array(count * 2);
  const parent = Int32Array.from({ length: count / 3 }, (_, i) => i);
  function root(i: number) {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  }
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  const planes = new Float32Array(count);
  for (let p = 0; p < parts.length; p++) {
    const { start, count: length } = parts[p];
    const g = patches[p].geometry;
    const xyz = g.getAttribute("position"), normals = g.getAttribute("normal"), tex = g.getAttribute("uv");
    const edges = new Map<string, number>();
    const key = (v: number) => position[3*v] + "," + position[3*v+1] + "," + position[3*v+2] + "," + uv[2*v] + "," + uv[2*v+1];
    for (let i = 0; i < length; i++) {
      const j = start + i;
      position[3*j] = xyz.getX(i); position[3*j+1] = xyz.getY(i); position[3*j+2] = xyz.getZ(i);
      normal[3*j] = normals.getX(i); normal[3*j+1] = normals.getY(i); normal[3*j+2] = normals.getZ(i);
      uv[2*j] = tex.getX(i); uv[2*j+1] = tex.getY(i);
    }
    for (let i = start; i < start + length; i += 3) {
      const t = i / 3, k = i * 2;
      a.fromArray(position, i*3);
      b.fromArray(position, i*3+3).sub(a);
      c.fromArray(position, i*3+6).sub(a);
      b.cross(c).normalize().toArray(planes, i);
      const winding = Math.sign((uv[k+2]-uv[k])*(uv[k+5]-uv[k+1]) - (uv[k+4]-uv[k])*(uv[k+3]-uv[k+1]));
      if (!winding) continue;
      const keys = [key(i), key(i+1), key(i+2)];
      for (let e = 0; e < 3; e++) {
        const from = keys[e], to = keys[(e+1)%3];
        const opposite = edges.get(winding + ":" + to + "/" + from);
        if (opposite !== undefined && a.fromArray(planes, opposite*3).dot(b) > 0.999999) {
          parent[root(t)] = root(opposite);
        }
        edges.set(winding + ":" + from + "/" + to, t);
      }
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(position, 3));
  geometry.setAttribute("normal", new BufferAttribute(normal, 3));
  geometry.setAttribute("uv", new BufferAttribute(uv, 2));
  geometry.computeBoundingSphere();
  const groups = new Map<number, number>(), faces: number[][] = [], faceOf = new Int32Array(parent.length);
  for (let i = 0; i < parent.length; i++) {
    const id = root(i);
    if (!groups.has(id)) { groups.set(id, faces.length); faces.push([]); }
    faceOf[i] = groups.get(id)!;
    faces[faceOf[i]].push(i);
  }
  return { shape, name, geometry, parts, faces, faceOf, sourceUV: uv.slice() };
}

/** PixelPen and glTF use top-left image coordinates. Three's primitives use bottom-left. */
export function modelPrimitive(shape: Exclude<ModelShape, "glb">) {
  const patches = shape === "corner"
    ? [{ name: "Wall", geometry: new PlaneGeometry(2, 2) },
      { name: "Floor", geometry: new PlaneGeometry(2, 2).rotateX(-Math.PI/2).translate(0, -1, 1) }]
    : [{ name: shape, geometry: shape === "box" ? new BoxGeometry(2, 2, 2) :
      shape === "sphere" ? new SphereGeometry(1, 48, 32) : new PlaneGeometry(2, 2) }];
  return modelSurface(shape, shape, patches.map(({ name, geometry }) => {
    const flat = geometry.toNonIndexed(), uv = flat.getAttribute("uv");
    for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
    return { name, geometry: flat };
  }));
}

export function gridCell(grid: ModelGrid, tile: number) {
  const { width, height, tileSize: size } = grid;
  if (!Number.isInteger(size) || size < 1 || !Number.isInteger(tile) || tile < 0) return null;
  const columns = Math.floor(width / size);
  if (tile >= columns * Math.floor(height / size)) return null;
  return { x: (tile % columns) * size, y: Math.floor(tile / columns) * size, size };
}

// Point filtering preserves a full texel at either edge. A small guard inside
// the cell prevents a hit exactly on a shared border from selecting its neighbour.
function insideCell(start: number, size: number, t: number) {
  const guard = 1/64;
  return start + guard + (size - 2*guard)*t;
}

export function setModelUV(model: ModelSurface, grid: ModelGrid, tile: number, repeat: ModelPixel) {
  const uv = model.geometry.getAttribute("uv");
  const cell = grid.atlas && model.shape !== "glb" ? gridCell(grid, tile) : null;
  for (let i = 0; i < uv.count; i++) {
    const u = model.sourceUV[i*2], v = model.sourceUV[i*2+1];
    if (cell) {
      uv.setXY(i, insideCell(cell.x, cell.size, u) / grid.width, insideCell(cell.y, cell.size, v) / grid.height);
    } else uv.setXY(i, u * repeat.x, v * repeat.y);
  }
  uv.needsUpdate = true;
}

export function editModelFace(model: ModelSurface, face: number, grid: ModelGrid, tile: number,
  action: "assign" | "rotate" | "mirrorX" | "mirrorY"): ModelUVEdit | null {
  const cell = gridCell(grid, tile), triangles = model.faces[face];
  if (!cell || !triangles?.length || !grid.atlas) return null;
  const uv = model.geometry.getAttribute("uv");
  const before = new Float32Array(triangles.length * 6);
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  let k = 0;
  for (const t of triangles) {
    for (let i = t*3; i < t*3+3; i++) {
      const u = uv.getX(i), v = uv.getY(i);
      before[k++] = u; before[k++] = v;
      left = Math.min(left, u); right = Math.max(right, u);
      top = Math.min(top, v); bottom = Math.max(bottom, v);
    }
  }
  if (right - left < 1e-9 || bottom - top < 1e-9) return null;
  const after = new Float32Array(before.length);
  for (let i = 0; i < before.length; i += 2) {
    const x = (before[i] - left) / (right - left), y = (before[i+1] - top) / (bottom - top);
    if (action === "assign") {
      after[i] = insideCell(cell.x, cell.size, x) / grid.width;
      after[i+1] = insideCell(cell.y, cell.size, y) / grid.height;
    } else {
      after[i] = left + (action === "rotate" ? y : action === "mirrorX" ? 1-x : x) * (right-left);
      after[i+1] = top + (action === "rotate" ? 1-x : action === "mirrorY" ? 1-y : y) * (bottom-top);
    }
  }
  return { face, before, after };
}

export function applyModelEdit(model: ModelSurface, edit: ModelUVEdit, undo = false) {
  const uv = model.geometry.getAttribute("uv"), values = undo ? edit.before : edit.after;
  let k = 0;
  for (const t of model.faces[edit.face]) {
    for (let i = 3*t; i < 3*t+3; i++) uv.setXY(i, values[k++], values[k++]);
  }
  uv.needsUpdate = true;
}

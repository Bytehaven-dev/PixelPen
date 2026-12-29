import { Box3, Triangle, Vector3 } from "three";
import type { Ray } from "three";
import type { ModelGrid, ModelPixel, ModelSurface, ModelUV } from "./modelGeometry";

export type ModelHit = ModelUV & { face: number };
type StrokeBlocked = { readonly ok: false; readonly reason: "UV_OUT_OF_RANGE" | "STROKE_LIMIT" };
export type StrokeSample = { readonly ok: true } | StrokeBlocked;
const sampled = { ok: true } as const;
const invalidUV: StrokeBlocked = { ok: false, reason: "UV_OUT_OF_RANGE" };
const strokeLimit: StrokeBlocked = { ok: false, reason: "STROKE_LIMIT" };

type Bounds = { box: Box3; left?: Bounds; right?: Bounds; triangles?: number[] };

/** A drag samples every screen pixel. Bound the cost by subdividing static
 * geometry once, and read live UVs only for the closest front-facing hit. */
export function modelPicker(model: ModelSurface) {
  const xyz = model.geometry.getAttribute("position"), uv = model.geometry.getAttribute("uv");
  const a = new Vector3(), b = new Vector3(), c = new Vector3(), p = new Vector3(), weights = new Vector3();
  function split(triangles: number[], depth: number): Bounds {
    const box = new Box3();
    for (const t of triangles) for (let j = 3*t; j < 3*t+3; j++) box.expandByPoint(a.fromBufferAttribute(xyz, j));
    if (triangles.length <= 32 || depth >= 18) return { box, triangles };
    box.getSize(a);
    const axis = a.x >= a.y && a.x >= a.z ? 0 : a.y >= a.z ? 1 : 2;
    const mid = box.getCenter(b).getComponent(axis)*3;
    const left: number[] = [], right: number[] = [];
    for (const t of triangles) {
      const i = t*3;
      const sum = xyz.getComponent(i,axis) + xyz.getComponent(i+1,axis) + xyz.getComponent(i+2,axis);
      (sum < mid ? left : right).push(t);
    }
    return !left.length || !right.length ? { box, triangles } : { box, left: split(left,depth+1), right: split(right,depth+1) };
  }
  const tree = split(Array.from(model.faceOf.keys()), 0);
  let distance = Infinity, triangle = -1;
  function pick(ray: Ray, bounds: Bounds, near: number) {
    if (!ray.intersectsBox(bounds.box)) return;
    if (bounds.left && bounds.right) { pick(ray,bounds.left,near); pick(ray,bounds.right,near); return; }
    for (const t of bounds.triangles!) {
      a.fromBufferAttribute(xyz,3*t); b.fromBufferAttribute(xyz,3*t+1); c.fromBufferAttribute(xyz,3*t+2);
      if (!ray.intersectTriangle(a,b,c,true,p)) continue;
      const d = p.distanceToSquared(ray.origin);
      if (d < near*near || d >= distance || !Triangle.getBarycoord(p,a,b,c,weights)) continue;
      distance = d; triangle = t;
      // The traversal reuses all scratch vectors, so retain only two weights.
      wx = weights.x; wy = weights.y;
    }
  }
  let wx = 0, wy = 0;
  return (ray: Ray, near = 0): ModelHit | null => {
    distance = Infinity; triangle = -1;
    pick(ray,tree,near);
    if (triangle < 0) return null;
    // The difference form keeps constant coordinates exactly on a texel boundary.
    const v = triangle*3, u0 = uv.getX(v+2), v0 = uv.getY(v+2);
    return {
      face: model.faceOf[triangle],
      u: u0 + wx*(uv.getX(v)-u0) + wy*(uv.getX(v+1)-u0),
      v: v0 + wx*(uv.getY(v)-v0) + wy*(uv.getY(v+1)-v0),
    };
  };
}

function pixelAxis(value: number, size: number, atlas: boolean) {
  return atlas ? Math.max(0, Math.min(size - 1, value)) : ((value % size) + size) % size;
}

export function modelPixel(hit: ModelUV, grid: ModelGrid): ModelPixel {
  return {
    x: pixelAxis(Math.floor(hit.u * grid.width), grid.width, grid.atlas),
    y: pixelAxis(Math.floor(hit.v * grid.height), grid.height, grid.atlas),
  };
}

/** Interpolate in continuous (unwrapped) UV only on one face. The caller
 * resamples the visible surface between pointer events. Never join islands. */
export function modelLine(from: ModelHit | null, to: ModelHit, grid: ModelGrid, add: (pixel: ModelPixel) => void | false): StrokeSample {
  const u1 = to.u * grid.width, v1 = to.v * grid.height;
  const endX = Math.floor(u1), endY = Math.floor(v1);
  // Non-finite or imprecise texel coordinates can prevent the line loop from advancing.
  if (!Number.isSafeInteger(endX) || !Number.isSafeInteger(endY)
    || (grid.atlas && (to.u < 0 || to.u > 1 || to.v < 0 || to.v > 1))) return invalidUV;
  if (!from || from.face !== to.face) return add(modelPixel(to, grid)) === false ? strokeLimit : sampled;
  const u0 = from.u * grid.width, v0 = from.v * grid.height;
  let x = Math.floor(u0), y = Math.floor(v0);
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)
    || (grid.atlas && (from.u < 0 || from.u > 1 || from.v < 0 || from.v > 1))) return invalidUV;
  const dx = Math.abs(endX - x), dy = Math.abs(endY - y);
  if (dx + dy > 8192) return strokeLimit;
  // Joining rounded endpoints can jump off a thin UV triangle and onto a
  // separate island. Subdivide longer spans before rounding. Symmetric
  // weights keep a boundary hit identical when the drag is reversed.
  const span = Math.max(dx, dy);
  const steps = span <= 1 ? span : Math.ceil(Math.max(Math.abs(u1-u0), Math.abs(v1-v0)));
  for (let i = 1; i <= steps; i++) {
    const nextX = i === steps || !dx ? endX : Math.floor(((steps-i)*u0 + i*u1) / steps);
    const nextY = i === steps || !dy ? endY : Math.floor(((steps-i)*v0 + i*v1) / steps);
    if (nextX === x && nextY === y) continue;
    x = nextX; y = nextY;
    if (add({ x: pixelAxis(x, grid.width, grid.atlas), y: pixelAxis(y, grid.height, grid.atlas) }) === false) return strokeLimit;
  }
  return sampled;
}

/** True when a texel has non-zero area in this UV triangle, including a
 * narrow sliver that does not cover the texel's centre. Ignore touching edges. */
function overlaps(uv: Float32Array, i: number, x0: number, y0: number, x1: number, y1: number, sign: number) {
  const eps = 1e-8;
  const l = Math.min(uv[i], uv[i+2], uv[i+4]), r = Math.max(uv[i], uv[i+2], uv[i+4]);
  const t = Math.min(uv[i+1], uv[i+3], uv[i+5]), b = Math.max(uv[i+1], uv[i+3], uv[i+5]);
  if (x1 <= l+eps || x0 >= r-eps || y1 <= t+eps || y0 >= b-eps) return false;
  for (let j = 0; j < 6; j += 2) {
    const a = i+j, next = i+(j+2)%6;
    const nx = (uv[a+1]-uv[next+1]) * sign, ny = (uv[next]-uv[a]) * sign;
    // An atlas border can be unbounded. Skip zero components to avoid 0 * Infinity.
    const dx = nx ? nx * ((nx > 0 ? x1 : x0) - uv[a]) : 0;
    const dy = ny ? ny * ((ny > 0 ? y1 : y0) - uv[a+1]) : 0;
    if (dx + dy <= 0) return false;
  }
  return true;
}

/** A collapsed UV still samples a point or segment. Match modelPixel's half-open
 * texels, including atlas clamping, without claiming the whole bounding box. */
function collapsedOverlaps(uv: Float32Array, i: number, x0: number, y0: number, x1: number, y1: number, grid: ModelGrid) {
  const { width, height, atlas } = grid;
  // Work in texels so shared corners stay exact on non-power-of-two grids.
  const l = Math.min(uv[i], uv[i+2], uv[i+4])*width, r = Math.max(uv[i], uv[i+2], uv[i+4])*width;
  const t = Math.min(uv[i+1], uv[i+3], uv[i+5])*height, b = Math.max(uv[i+1], uv[i+3], uv[i+5])*height;
  const left = uv[i]*width === l ? i : uv[i+2]*width === l ? i+2 : i+4;
  const ascending = uv[left+1]*height === t;
  if (!atlas) {
    if (l === r && t === b) {
      return x0 === pixelAxis(Math.floor(l), width, false) && y0 === pixelAxis(Math.floor(t), height, false);
    }
    // Adjacent texels are indistinguishable beyond the exact integer range.
    if (Math.max(-l, r, -t, b) >= Number.MAX_SAFE_INTEGER) return true;
    // Start at the first copy of each texel strip along the segment.
    x0 += Math.ceil((Math.floor(l)-x0)/width)*width;
    y0 += (ascending ? Math.ceil((Math.floor(t)-y0)/height) : Math.floor((Math.floor(b)-y0)/height))*height;
    x1 = x0+1; y1 = y0+1;
  }
  // Merge the parameter intervals for the two axes. The work grows with the
  // crossed repeats, not the area of their bounding box. A descending V
  // reaches the included (lower) edge last, so that corner counts too.
  for (let step = 0; step < 256; step++) {
    if (r < x0 || l >= x1 || b < y0 || t >= y1) return false;
    if (l === r || t === b) return true;
    const startX = (x0-l)/(r-l), endX = (x1-l)/(r-l);
    const startY = ascending ? (y0-t)/(b-t) : (b-y1)/(b-t);
    const endY = ascending ? (y1-t)/(b-t) : (b-y0)/(b-t);
    if (endX > startY && (ascending ? startX < endY : startX <= endY)) return true;
    if (atlas) return false;
    if (endX <= startY) { x0 += width; x1 += width; }
    else { y0 += ascending ? height : -height; y1 = y0+1; }
  }
  return true; // Bound work conservatively for pathological GLB coordinates.
}

// A point or line endpoint exactly on a boundary belongs to the next cell.
function cellEnd(value: number, sign: number) {
  return sign ? Math.ceil(value) : Math.floor(value)+1;
}

/** Small UV-space index, rebuilt only after topology/UV changes. Full-size
 * and repeated faces go in a separate bucket to bound memory on large GLBs. */
export function modelPixelFaces(model: ModelSurface, grid: ModelGrid) {
  const uv = model.geometry.getAttribute("uv").array as Float32Array;
  const columns = Math.min(32, grid.width), rows = Math.min(32, grid.height);
  const buckets: number[][] = Array.from({ length: columns*rows }, () => []);
  const wide: number[] = [];
  const winding = new Int8Array(model.faceOf.length);
  for (let i = 0; i < uv.length; i += 6) {
    const sign = Math.sign((uv[i+2]-uv[i])*(uv[i+5]-uv[i+1]) - (uv[i+4]-uv[i])*(uv[i+3]-uv[i+1]));
    winding[i/6] = sign;
    const x0 = Math.floor(Math.min(uv[i], uv[i+2], uv[i+4])*columns);
    const x1 = cellEnd(Math.max(uv[i], uv[i+2], uv[i+4])*columns, sign)-1;
    const y0 = Math.floor(Math.min(uv[i+1], uv[i+3], uv[i+5])*rows);
    const y1 = cellEnd(Math.max(uv[i+1], uv[i+3], uv[i+5])*rows, sign)-1;
    if (x0 < 0 || x1 >= columns || y0 < 0 || y1 >= rows || (x1-x0+1)*(y1-y0+1) > 64) wide.push(i);
    else for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) buckets[y*columns+x].push(i);
  }
  const w = 1/grid.width, h = 1/grid.height;
  return (pixel: ModelPixel) => {
    const found = new Set<number>();
    const x = pixel.x*w, y = pixel.y*h;
    // ClampToEdge samples a border texel even for UVs entirely outside [0,1].
    const left = grid.atlas && pixel.x === 0 ? -Infinity : pixel.x;
    const right = grid.atlas && pixel.x === grid.width-1 ? Infinity : pixel.x+1;
    const top = grid.atlas && pixel.y === 0 ? -Infinity : pixel.y;
    const bottom = grid.atlas && pixel.y === grid.height-1 ? Infinity : pixel.y+1;
    function test(i: number) {
      const face = model.faceOf[i/6];
      if (found.has(face)) return;
      const sign = winding[i/6];
      if (!sign) {
        if (collapsedOverlaps(uv, i, left, top, right, bottom, grid)) found.add(face);
        return;
      }
      if (overlaps(uv, i, left*w, top*h, right*w, bottom*h, sign)) { found.add(face); return; }
      if (grid.atlas) return;
      const x0 = Math.floor(Math.min(uv[i], uv[i+2], uv[i+4])), x1 = Math.ceil(Math.max(uv[i], uv[i+2], uv[i+4]));
      const y0 = Math.floor(Math.min(uv[i+1], uv[i+3], uv[i+5])), y1 = Math.ceil(Math.max(uv[i+1], uv[i+3], uv[i+5]));
      // Be conservative on pathological repeats. Never iterate over an unlimited range.
      if ((x1-x0)*(y1-y0) > 256 || Math.max(Math.abs(x0), Math.abs(y0)) > 1e6) { found.add(face); return; }
      for (let v = y0; v < y1; v++) for (let u = x0; u < x1; u++) {
        if ((u || v) && overlaps(uv, i, x+u, y+v, right*w+u, bottom*h+v, sign)) { found.add(face); return; }
      }
    }
    for (let v = Math.floor(y*rows); v < Math.min(rows, Math.ceil((y+h)*rows)); v++) {
      for (let u = Math.floor(x*columns); u < Math.min(columns, Math.ceil((x+w)*columns)); u++) {
        buckets[v*columns+u].forEach(test);
      }
    }
    wide.forEach(test);
    return found;
  };
}

/** A blocked stroke commits nothing, even if only its final texel is shared. */
export function modelStroke(grid: ModelGrid, facesAt: ReturnType<typeof modelPixelFaces>, allowShared: boolean) {
  const points: ModelPixel[] = [], shared = new Set<number>(), visited = new Set<number>();
  // Indices of the first new texel after a miss or face change. Keep the flat,
  // deduplicated stroke for sharing checks and a single undoable commit.
  const breaks: number[] = [];
  let discontinuous = false;
  let prior: ModelHit | null = null;
  let blocked: StrokeBlocked | undefined;
  function sample(hit: ModelHit | null): StrokeSample {
    if (blocked) return blocked;
    if (hit && (shared.size === 0 || allowShared)) {
      if (prior?.face !== hit.face) discontinuous = points.length > 0;
      const result = modelLine(prior, hit, grid, pixel => {
        const id = pixel.y * grid.width + pixel.x;
        if (visited.has(id)) return;
        if (points.length >= 65536) return false;
        if (discontinuous) { breaks.push(points.length); discontinuous = false; }
        visited.add(id);
        for (const face of facesAt(pixel)) if (face !== hit.face) shared.add(face);
        points.push(pixel);
      });
      if (!result.ok) {
        blocked = result;
        return result;
      }
    }
    prior = hit;
    return sampled;
  }
  return { sample, shared, points, breaks, finish: () => blocked || (!allowShared && shared.size) ? [] : points };
}

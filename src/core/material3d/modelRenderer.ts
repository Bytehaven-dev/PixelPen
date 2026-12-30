import {
  BufferAttribute, BufferGeometry, ClampToEdgeWrapping, DataTexture, DirectionalLight, DoubleSide,
  EdgesGeometry, HemisphereLight, LineBasicMaterial, LineSegments, LinearFilter, LinearMipmapLinearFilter,
  Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial, NearestFilter, NearestMipmapLinearFilter, PerspectiveCamera,
  PMREMGenerator, Raycaster, RepeatWrapping, Scene, ShaderMaterial, SRGBColorSpace, Vector2, Vector3, WebGLRenderer,
} from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import type { Material3DMaps } from "./types";
import type { ModelGrid, ModelSurface } from "./modelGeometry";
import type { ModelHit } from "./modelPaint";
import { modelPicker, modelPixel } from "./modelPaint";

export type ModelFilter = "nearest" | "mipmap" | "smooth";
const components = { normal: -1, ao: 0, roughness: 1, metallic: 2 } as const;
export type ModelInspection = "lit" | "noNormal" | "fixedRoughness" | keyof typeof components;

/** Stop before adjacent atlas cells mix. For odd-sized cells the last safe
 * level is the last one with an integral number of texels per cell. */
export function atlasMipmaps(data: Uint8Array, width: number, height: number, size: number, srgb: boolean) {
  const levels = [{ data, width, height }];
  const linear = srgb ? Float32Array.from({ length: 256 }, (_, i) => (i/255) ** 2.2) : null;
  while (size > 1 && !(size%2) && !(width%2) && !(height%2)) {
    const next = new Uint8Array(width * height);
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x += 2) {
        for (let c = 0; c < 4; c++) {
          const i = (y*width+x)*4+c, j = i + width*4;
          const a = data[i], b = data[i+4], d = data[j], e = data[j+4];
          next[y*width+2*x+c] = Math.round(linear && c < 3
            ? 255*((linear[a]+linear[b]+linear[d]+linear[e])/4)**(1/2.2)
            : (a+b+d+e)/4);
        }
      }
    }
    size /= 2; width /= 2; height /= 2;
    data = next;
    levels.push({ data, width, height });
  }
  return levels;
}

export function modelMaterial(maps: Material3DMaps, atlasSize: number, filter: ModelFilter, preview = false) {
  const { width, height } = maps;
  let hasAlpha = false;
  function texture(key: "base" | "normal" | "orm" | "emission") {
    const pixels = maps[key];
    const data = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength).slice();
    if (key === "base") {
      for (let i = 0; i < data.length; i += 4) {
        const alpha = data[i+3]/255;
        if (alpha === 1) continue;
        hasAlpha = true;
        // Keep unpainted surfaces visible and pickable in the editor only.
        if (preview) {
          const gray = ((Math.floor(i/4/width/4) + Math.floor(i/4%width/4)) % 2) ? 112 : 127;
          for (let c = 0; c < 3; c++) data[i+c] = data[i+c]*alpha + gray*(1-alpha);
          data[i+3] = 255;
        }
      }
    }
    const tex = new DataTexture(data, width, height);
    tex.name = key;
    const srgb = key === "base" || key === "emission";
    if (srgb) tex.colorSpace = SRGBColorSpace;
    tex.wrapS = tex.wrapT = atlasSize ? ClampToEdgeWrapping : RepeatWrapping;
    const smooth = filter === "smooth" && !atlasSize;
    tex.magFilter = smooth ? LinearFilter : NearestFilter;
    // GLB has no way to store a per-cell maximum LOD. Export atlases as point-filtered.
    const mip = filter !== "nearest" && (!atlasSize || (preview && !(atlasSize%2)));
    tex.minFilter = !mip ? NearestFilter : smooth ? LinearMipmapLinearFilter : NearestMipmapLinearFilter;
    tex.anisotropy = smooth ? 4 : 1;
    tex.generateMipmaps = mip && !atlasSize;
    if (mip && atlasSize) tex.mipmaps = atlasMipmaps(data, width, height, atlasSize, srgb);
    tex.needsUpdate = true;
    return tex;
  }
  const map = texture("base"), normalMap = texture("normal"), orm = texture("orm"), emissiveMap = texture("emission");
  const material = new MeshStandardMaterial({
    map, normalMap, normalScale: new Vector2(1, -1), roughnessMap: orm, metalnessMap: orm,
    aoMap: orm, roughness: 1, metalness: 1, emissiveMap, emissive: 0xffffff, transparent: hasAlpha && !preview,
  });
  material.name = "PixelPen";
  return { material, dispose() {
    for (const tex of [map, normalMap, orm, emissiveMap]) tex.dispose();
    material.dispose();
  } };
}

/** Reuse the preview textures (including atlas-safe mip levels) across comparisons.
 * GLB export always builds its own unmodified standard material. */
export function modelPreview(maps: Material3DMaps, atlasSize: number, filter: ModelFilter) {
  const { material, dispose } = modelMaterial(maps, atlasSize, filter, true);
  const normal = material.normalMap, orm = material.roughnessMap;
  // Data textures hold the actual +Y normal bytes and linear ORM values. Display
  // them directly, without lighting, tone mapping or linear-to-sRGB conversion.
  const raw = new ShaderMaterial({
    uniforms: { channelMap: { value: normal }, component: { value: -1 } },
    vertexShader: `
      varying vec2 texCoord;
      void main() {
        texCoord = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying vec2 texCoord;
      uniform sampler2D channelMap;
      uniform int component;
      void main() {
        vec3 data = texture2D(channelMap, texCoord).rgb;
        if (component >= 0) data = vec3(data[component]);
        gl_FragColor = vec4(data, 1.0);
      }`,
  });
  function inspect(mode: ModelInspection) {
    if (mode !== "lit" && mode !== "noNormal" && mode !== "fixedRoughness") {
      raw.uniforms.channelMap.value = mode === "normal" ? normal : orm;
      raw.uniforms.component.value = components[mode];
      return raw;
    }
    const normalMap = mode === "noNormal" ? null : normal;
    const roughnessMap = mode === "fixedRoughness" ? null : orm;
    if (material.normalMap !== normalMap || material.roughnessMap !== roughnessMap) {
      material.normalMap = normalMap;
      material.roughnessMap = roughnessMap;
      material.roughness = roughnessMap ? 1 : 0.5;
      material.needsUpdate = true;
    }
    return material;
  }
  return { inspect, map: material.map, dispose() { raw.dispose(); dispose(); } };
}

function highlight(color: number) {
  const surface = new Mesh(new BufferGeometry(), new MeshBasicMaterial({
    color, transparent: true, opacity: 0.16, side: DoubleSide, depthWrite: false, polygonOffset: true,
    polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  }));
  const lines = new LineSegments(new BufferGeometry(), new LineBasicMaterial({
    color, transparent: true, opacity: 0.94, depthTest: false, depthWrite: false,
  }));
  surface.add(lines);
  surface.visible = false;
  lines.renderOrder = 4;
  function set(model: ModelSurface, ids: number[]) {
    surface.visible = !!ids.length;
    if (!surface.visible) return;
    const positions = model.geometry.getAttribute("position");
    const vertices: number[] = [];
    for (const id of ids) for (const t of model.faces[id] ?? []) {
      for (let i = 3*t; i < 3*t+3; i++) vertices.push(positions.getX(i), positions.getY(i), positions.getZ(i));
    }
    surface.geometry.dispose(); lines.geometry.dispose();
    surface.geometry = new BufferGeometry().setAttribute("position", new BufferAttribute(new Float32Array(vertices), 3));
    lines.geometry = new EdgesGeometry(surface.geometry);
  }
  return { surface, set, dispose() {
    surface.geometry.dispose(); lines.geometry.dispose(); surface.material.dispose(); lines.material.dispose();
  } };
}

/** Perspective interpolation can round even a constant UV down across a texel
 * boundary. Centre constant axes for nearest sampling only. GLB triangles own
 * their corners, so the preview can do this without moving neighbours or the
 * authored UVs used for picking, history and export. */
function previewGeometry(source: BufferGeometry) {
  const geometry = new BufferGeometry();
  const uv = source.getAttribute("uv") as BufferAttribute, display = uv.clone();
  geometry.setAttribute("position", source.getAttribute("position"));
  geometry.setAttribute("normal", source.getAttribute("normal"));
  geometry.setAttribute("uv", display);
  geometry.boundingSphere = source.boundingSphere;
  let revision = -1, previous: ModelGrid | null = null;
  return { geometry, sync(grid: ModelGrid | null) {
    if (revision === uv.version && previous?.width === grid?.width && previous?.height === grid?.height
      && previous?.atlas === grid?.atlas) return;
    revision = uv.version; previous = grid;
    display.copyArray(uv.array);
    if (grid) for (let i = 0; i < uv.count; i += 3) {
      const u = uv.getX(i), v = uv.getY(i);
      const fixedU = u === uv.getX(i+1) && u === uv.getX(i+2);
      const fixedV = v === uv.getY(i+1) && v === uv.getY(i+2);
      if (!fixedU && !fixedV) continue;
      const pixel = modelPixel({ u, v }, grid);
      for (let j = i; j < i+3; j++) {
        if (fixedU) display.setX(j, (pixel.x+0.5)/grid.width);
        if (fixedV) display.setY(j, (pixel.y+0.5)/grid.height);
      }
    }
    display.needsUpdate = true;
  } };
}

function environmentMap(renderer: WebGLRenderer) {
  if (!renderer.extensions.has("EXT_color_buffer_float")) return null;
  const room = new RoomEnvironment(), generator = new PMREMGenerator(renderer);
  try { return generator.fromScene(room); }
  finally { generator.dispose(); room.dispose(); }
}

/** A single renderer per mounted view. Drawing, camera and light changes share
 * one invalidation queue, so an idle preview never spins a render loop. */
export function createModelRenderer(canvas: HTMLCanvasElement) {
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const scene = new Scene(), camera = new PerspectiveCamera(36, 1, 0.01, 150);
  const key = new DirectionalLight(0xfff4e9, 2.3), fill = new HemisphereLight(0xdceaff, 0xe7cdb4, 1.1);
  scene.add(key, fill);
  let target = environmentMap(renderer);
  scene.environment = target?.texture ?? null;
  scene.environmentIntensity = 0.48;
  const selected = highlight(0x55b8ff), shared = highlight(0xffa343);
  const ray = new Raycaster(), ndc = new Vector2(), focus = new Vector3(), focusDirection = new Vector3(), inverse = new Matrix4();
  let pick: ReturnType<typeof modelPicker>;
  let model: ModelSurface | undefined, mesh: Mesh<BufferGeometry, MeshStandardMaterial | ShaderMaterial> | undefined;
  let paint: ReturnType<typeof modelPreview> | undefined, inspection: ModelInspection = "lit";
  let preview: ReturnType<typeof previewGeometry> | undefined, nearest: ModelGrid | null = null;
  let yaw = 0, pitch = 0, distance = 1, lightX = -0.65, lightY = 0.65, frame = 0;
  const clamp = (value: number, bound: number) => Math.max(-bound, Math.min(bound, value));
  function update() {
    const d = distance * Math.max(1, 1/camera.aspect);
    camera.position.setFromSphericalCoords(d, Math.PI/2 - pitch, yaw).add(focus);
    camera.lookAt(focus);
    camera.updateMatrixWorld();
    key.position.setFromSphericalCoords(1, Math.PI/2 - lightY, lightX).applyQuaternion(camera.quaternion);
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      preview?.sync(nearest);
      renderer.render(scene, camera);
    });
  }
  // Pointer coordinates use the fractional CSS box, even when the backing
  // buffer is rounded to whole pixels.
  let width = 0, height = 0;
  function resize() {
    ({ width, height } = canvas.getBoundingClientRect());
    if (!width || !height) return;
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
    camera.aspect = width/height; camera.updateProjectionMatrix();
    update();
  }
  // Drop bindings while they still belong to the old context. Three can
  // upload the CPU geometry and maps again, but the environment is GPU-only.
  function releaseResources() {
    cancelAnimationFrame(frame); frame = 0;
    selected.dispose(); shared.dispose();
    mesh?.geometry.dispose(); paint?.dispose();
    scene.environment = null;
    target?.dispose(); target = null;
  }
  function restore() {
    target = environmentMap(renderer);
    scene.environment = target?.texture ?? null;
    resize();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas); resize();
  canvas.addEventListener("webglcontextlost", releaseResources);
  canvas.addEventListener("webglcontextrestored", restore);
  function reset() {
    const shape = model?.shape;
    yaw = shape === "box" ? 0.62 : shape === "corner" ? -0.4 : 0;
    pitch = shape === "box" ? 0.39 : shape === "corner" ? 0.48 : 0;
    distance = shape === "plane" ? 2.78 : 3.82;
    focus.set(0,0,0); lightX = -0.65; lightY = 0.65;
    update();
  }
  function replaceMesh() {
    if (!model || !paint) return;
    if (mesh) { scene.remove(mesh); mesh.geometry.dispose(); }
    preview = model.shape === "glb" ? previewGeometry(model.geometry) : undefined;
    mesh = new Mesh(preview?.geometry ?? model.geometry, paint.inspect(inspection));
    const sphere = model.geometry.boundingSphere!;
    mesh.scale.setScalar(1 / sphere.radius);
    mesh.position.copy(sphere.center).multiplyScalar(-1/sphere.radius);
    mesh.add(selected.surface, shared.surface);
    mesh.updateMatrixWorld();
    inverse.copy(mesh.matrixWorld).invert();
    pick = modelPicker(model);
    scene.add(mesh);
    update();
  }
  return {
    reset, update,
    surface(next: ModelSurface) {
      if (model === next) return;
      model = next;
      selected.surface.visible = shared.surface.visible = false;
      replaceMesh(); reset();
    },
    textures(maps: Material3DMaps, atlasSize: number, filter: ModelFilter) {
      paint?.dispose();
      paint = modelPreview(maps, atlasSize, filter);
      nearest = paint.map?.magFilter === NearestFilter
        ? { width: maps.width, height: maps.height, atlas: !!atlasSize, tileSize: atlasSize } : null;
      if (mesh) { mesh.material = paint.inspect(inspection); update(); }
      else replaceMesh();
    },
    inspect(mode: ModelInspection) {
      inspection = mode;
      // Keep the face outlines for picking, but never tint raw channel values.
      selected.surface.material.visible = shared.surface.material.visible = !(mode in components);
      if (mesh && paint) { mesh.material = paint.inspect(mode); update(); }
    },
    mark(face: number | null, others: number[]) {
      if (!model) return;
      selected.set(model, face === null ? [] : [face]);
      shared.set(model, others);
      update();
    },
    turn(dx: number, dy: number) {
      yaw -= dx*0.012;
      if (model?.shape === "plane" || model?.shape === "corner") yaw = clamp(yaw, 1.42);
      pitch = clamp(pitch + dy*0.012, 1.49);
      update();
    },
    moveLight(dx: number, dy: number) {
      lightX += dx*0.015; lightY = clamp(lightY - dy*0.015, 1.56);
      update();
    },
    pan(dx: number, dy: number) {
      focus.add(new Vector3(-dx, dy, 0).applyQuaternion(camera.quaternion)
        .multiplyScalar(distance * 0.65 / Math.max(1, Math.min(canvas.clientWidth, canvas.clientHeight))));
      update();
    },
    zoom(multiplier: number) {
      distance = Math.min(35, Math.max(0.12, distance*multiplier));
      update();
    },
    hit(x: number, y: number): ModelHit | null {
      if (!mesh || !model || x < 0 || y < 0 || x >= width || y >= height || renderer.getContext().isContextLost()) return null;
      ndc.set(2*x/width - 1, 1 - 2*y/height);
      ray.setFromCamera(ndc, camera);
      const near = camera.near / Math.abs(ray.ray.direction.dot(camera.getWorldDirection(focusDirection)));
      return pick(ray.ray.applyMatrix4(inverse), near / mesh.scale.x);
    },
    dispose() {
      observer.disconnect();
      canvas.removeEventListener("webglcontextlost", releaseResources);
      canvas.removeEventListener("webglcontextrestored", restore);
      releaseResources();
      renderer.dispose();
      // React layout cleanup runs before removal and may reuse the same canvas.
      queueMicrotask(() => {
        if (!canvas.isConnected && !renderer.getContext().isContextLost() && renderer.extensions.has("WEBGL_lose_context")) {
          renderer.forceContextLoss();
        }
      });
    },
  };
}

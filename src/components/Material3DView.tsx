import { useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ask, save } from "@tauri-apps/plugin-dialog";
import {
  Box, Boxes, Download, FlipHorizontal2, FlipVertical2, FolderOpen, Focus, Grid2x2, MousePointer2,
  Orbit, Paintbrush, Redo2, RotateCw, Scan, Sun, Undo2, ZoomIn, ZoomOut,
} from "lucide-react";
import { IconButton } from "../ui";
import { ScrubNumber, SegmentedControl, VisualSelect } from "./ui/Controls";
import { applyModelEdit, editModelFace, modelPrimitive, modelRepeats, setModelUV } from "../core/material3d/modelGeometry";
import type { ModelGrid, ModelPixel, ModelShape, ModelSurface, ModelUVEdit } from "../core/material3d/modelGeometry";
import { tryExportModelGLB, tryLoadModelGLB, MAX_MODEL_BYTES, ModelFileError } from "../core/material3d/modelGlb";
import { modelMaterial } from "../core/material3d/modelMaterial";
import { prepareMaterial } from "../core/material3d/preparation";
import { toAppError } from "../core/errors";
import { recordDiagnostic } from "../core/diagnostics";
import { toUserMessage } from "../core/errorMessages";
import { modelPixel, modelPixelFaces, modelStroke } from "../core/material3d/modelPaint";
import type { ModelHit } from "../core/material3d/modelPaint";
import { createModelRenderer } from "../core/material3d/webglRenderer";
import type { ModelFilter, ModelInspection } from "../core/material3d/webglRenderer";
import type { Material3DChannel, Material3DMaps } from "../core/material3d/types";
import "./material3d-view.css";
import { modelGridKey, trackModelChanges } from "../core/material3d/workspace";

export type Material3DViewProps = {
  maps: Material3DMaps; atlas: boolean; tileSize: number; tile: number; channel: Material3DChannel;
  paintKey?: object | null;
  onPaint: (points: ModelPixel[], breaks: readonly number[]) => void;
  onError: (message: string) => void;
  en: boolean;
  sessionKey?: object;
  onLocate?: (pixel: ModelPixel | undefined) => void;
};

type Tool = "orbit" | "light" | "pick" | "paint" | "tile";
type ModelEntry = {
  model: ModelSurface; undo: ModelUVEdit[]; redo: ModelUVEdit[];
  oldest?: ModelUVEdit; saved?: ModelUVEdit;
};
type Location = { pixel: ModelPixel; face: number | null; others: number[] };
type Gesture = {
  pointer: number; tool: Tool | "pan"; x: number; y: number; moved: boolean;
  stroke?: ReturnType<typeof modelStroke> & { commit: Material3DViewProps["onPaint"] };
  last?: ModelHit; tracePoints: string;
};
type Session = {
  key: number; shape: ModelShape; entries: Map<ModelShape, ModelEntry>; grid: string;
  filter: ModelFilter; repeat: number; metres: number; density: number; units: boolean;
};

// Cache CPU geometry only. Closing the tab drops its key, while switching tabs
// releases the WebGL resources without losing a GLB or unsaved per-face edits.
const sessions = new WeakMap<object, Session>();
let nextKey = 0;
function entry(model: ModelSurface): ModelEntry {
  return { model, undo: [], redo: [] };
}

function head(item: ModelEntry) {
  return item.undo.at(-1) ?? item.oldest;
}

export function Material3DView(props: Material3DViewProps) {
  const fallback = useRef({}), key = props.sessionKey ?? fallback.current;
  const grid = modelGridKey(props.maps, props);
  let session = sessions.get(key);
  if (!session || session.grid !== grid) {
    session = {
      key: ++nextKey, shape: props.atlas ? "box" : "plane", entries: new Map(), grid,
      filter: "nearest", repeat: 1, metres: 2, density: 64, units: false,
    };
    sessions.set(key, session);
  }
  return <ModelView key={session.key} {...props} session={session} />;
}

function ModelView({ maps, atlas, tileSize, tile, channel, paintKey = maps, onPaint, onLocate, onError, en, session, sessionKey }:
  Material3DViewProps & { session: Session }) {
  const t = (zh: string, english: string) => en ? english : zh;
  const canvas = useRef<HTMLCanvasElement>(null), file = useRef<HTMLInputElement>(null);
  const thumb = useRef<HTMLCanvasElement>(null), trace = useRef<SVGPolylineElement>(null);
  const renderer = useRef<ReturnType<typeof createModelRenderer> | null>(null), drag = useRef<Gesture | null>(null);
  const [tool, setTool] = useState<Tool>("orbit"), [allowShared, setAllowShared] = useState(false);
  const [inspection, setInspection] = useState<ModelInspection>("lit");
  const [where, setWhere] = useState<Location | null>(null), [blocked, setBlocked] = useState(false);
  const [busy, setBusy] = useState(false), [unavailable, setUnavailable] = useState(false);
  const [note, setNote] = useState("");
  const [, refresh] = useReducer(n => n + 1, 0);
  const [uvVersion, updateUV] = useReducer(n => n + 1, 0);
  const { width, height } = maps;
  const grid: ModelGrid = useMemo(() => ({ width, height, atlas, tileSize }), [width, height, atlas, tileSize]);
  const { shape, filter, repeat, metres, density, units } = session;
  const previewTile = atlas && (shape === "sphere" || shape === "plane") ? tile : 0;
  const canAssign = atlas && shape !== "sphere" && shape !== "plane";
  if (shape !== "glb" && !session.entries.has(shape)) {
    const surface = modelPrimitive(shape);
    setModelUV(surface, grid, previewTile, { x: 1, y: 1 });
    session.entries.set(shape, entry(surface));
  }
  const current = session.entries.get(shape)!, { model, undo, redo } = current;
  const dirty = current.saved !== head(current);
  function trackSession() {
    // A GLB save can finish after this tab has moved on to a different grid.
    if (sessionKey && sessions.get(sessionKey) !== session) return;
    trackModelChanges(sessionKey, [...session.entries.values()].some(item => item.saved !== head(item)));
  }
  const physical = units && (shape === "plane" || shape === "box" || shape === "corner");
  const count = physical ? modelRepeats(metres, density, width, height) : { x: repeat, y: repeat };
  const face = where?.face ?? null;
  const active = useRef(false);
  const fileJob = useRef<AbortController | null>(null);
  const currentMaps = useRef(maps);
  const lastThumbBase = useRef<Uint8ClampedArray | null>(null);
  const facesAt = useRef<ReturnType<typeof modelPixelFaces> | null>(null);
  const errors = useRef(onError);
  errors.current = onError;

  useLayoutEffect(() => {
    active.current = true;
    const el = canvas.current!;
    try {
      renderer.current = createModelRenderer(el);
    } catch (error) {
      recordDiagnostic("material.renderer", error);
      setUnavailable(true);
    }
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (!drag.current) renderer.current?.zoom(Math.exp(Math.max(-1, Math.min(1, event.deltaY * (event.deltaMode ? 0.04 : 0.0012)))));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("webglcontextlost", cancel);
    return () => {
      active.current = false;
      fileJob.current?.abort();
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("webglcontextlost", cancel);
      renderer.current?.dispose(); renderer.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    renderer.current?.surface(model);
    setAllowShared(false); setBlocked(false);
  }, [model]);
  // Switching a plane/sphere cell changes the UV under the pick. On assignable
  // meshes the selected tile is only a destination, so keep the selected face.
  useLayoutEffect(() => { setWhere(null); }, [model, previewTile, count.x, count.y]);
  useLayoutEffect(() => { onLocate?.(where?.pixel); }, [where?.pixel]);
  useLayoutEffect(() => {
    if (!atlas || model.shape === "plane" || model.shape === "sphere") {
      setModelUV(model, grid, previewTile, atlas ? { x: 1, y: 1 } : { x: count.x, y: count.y });
    }
    const lookup = modelPixelFaces(model, grid);
    facesAt.current = lookup;
    setWhere(previous => {
      if (!previous) return null;
      const ids = lookup(previous.pixel);
      if (previous.face !== null) ids.delete(previous.face);
      return { ...previous, others: [...ids] };
    });
    renderer.current?.update();
  }, [model, grid, atlas, previewTile, count.x, count.y, uvVersion]);
  useLayoutEffect(() => {
    currentMaps.current = maps;
    renderer.current?.textures(maps, atlas ? tileSize : 0, filter);
    if (lastThumbBase.current !== maps.base) {
      lastThumbBase.current = maps.base;
      const image = thumb.current?.getContext("2d");
      image?.putImageData(new ImageData(maps.base, width, height), 0, 0);
    }
  }, [maps, atlas, tileSize, filter, width, height]);
  useLayoutEffect(() => { renderer.current?.inspect(inspection); }, [inspection]);
  useLayoutEffect(() => {
    renderer.current?.mark(where?.face ?? null, where?.others ?? []);
  }, [model, where, uvVersion]);
  useLayoutEffect(() => {
    drag.current = null;
    trace.current?.removeAttribute("points");
    setBlocked(false); setNote("");
  }, [channel, model, tool, previewTile, uvVersion, count.x, count.y]);
  useLayoutEffect(() => {
    if (!paintKey && tool === "paint") {
      setTool("orbit");
      setAllowShared(false);
    }
    if (!drag.current?.stroke) return;
    cancel();
    setNote(t("编辑目标已变化，已取消笔画。", "Paint target changed. Stroke cancelled."));
  }, [paintKey]);

  function changeShape(next: ModelShape) {
    if (next === shape && session.entries.get(next) === current) return;
    session.shape = next;
    setTool("orbit"); setWhere(null); setAllowShared(false); refresh();
  }
  function reportFileError(context: string, error: unknown) {
    if (toAppError(error).kind === "cancelled") return;
    if (error instanceof ModelFileError) {
      if (active.current) setNote(t(error.labels.zh, error.labels.en));
      return;
    }
    recordDiagnostic(context, error);
    if (active.current) errors.current(toUserMessage(error));
  }
  async function openFile(picked?: File) {
    if (!picked || fileJob.current) return;
    if (picked.size > MAX_MODEL_BYTES) {
      setNote(t("GLB 最大支持 64 MB。", "GLB limit is 64 MB."));
      return;
    }
    const job = fileJob.current = new AbortController();
    const currentView = () => active.current && !job.signal.aborted && (!sessionKey || sessions.get(sessionKey) === session);
    setBusy(true); setNote("");
    try {
      const imported = await prepareMaterial(job.signal, async interrupted => {
        const buffer = await picked.arrayBuffer();
        if (!currentView()) job.abort();
        return interrupted() ?? tryLoadModelGLB(buffer, picked.name);
      });
      if (!currentView()) return;
      if (!imported.ok) return reportFileError("material.open", imported.error);
      const existing = session.entries.get("glb");
      if (existing && existing.saved !== head(existing)) {
        const question = t("替换现有模型会丢弃未保存的 UV 编辑，继续吗？", "Replace this model and discard its unsaved UV edits?");
        if (!(isTauri() ? await ask(question, { kind: "warning" }) : window.confirm(question))) return;
      }
      if (!currentView()) return;
      session.entries.set("glb", entry(imported.value));
      trackSession();
      session.repeat = 1;
      changeShape("glb");
    } catch (error) { reportFileError("material.open", error); }
    finally { fileJob.current = null; if (active.current) setBusy(false); }
  }
  async function saveCopy() {
    if (fileJob.current) return;
    const job = fileJob.current = new AbortController();
    setBusy(true); setNote("");
    const last = head(current), native = isTauri();
    // Changing the preview cell rewrites UVs without adding a history entry.
    // Atlas mipmaps are preview-only: the GLB always uses point filtering.
    const uv = atlas ? model.geometry.getAttribute("uv") : null;
    const uvBuffer = uv && "data" in uv ? uv.data : uv;
    const uvRevision = uvBuffer?.version;
    const exportFilter = atlas ? "nearest" : session.filter;
    function changed() {
      if (currentMaps.current === maps && head(current) === last && session.shape === shape &&
          session.units === units && session.metres === metres && session.density === density && session.repeat === repeat &&
          uvBuffer?.version === uvRevision && (atlas || session.filter === exportFilter)) return false;
      setNote(t("材质或 UV 已变化，请重新保存。", "Material or UVs changed. Save again."));
      return true;
    }
    const name = model.name.replace(/\.glb$/i, "").replace(/[<>:"/\\|?*]/g, "_") + "-PixelPen.glb";
    try {
      const path = native ? await save({
        title: t("保存 GLB 副本", "Save GLB copy"), defaultPath: name, filters: [{ name: "GLB", extensions: ["glb"] }],
      }) : name;
      if (!path || !active.current || job.signal.aborted || (sessionKey && sessions.get(sessionKey) !== session)) return;
      if (native && !/\.glb$/i.test(path)) return setNote(t("请使用 .glb 文件扩展名。", "Use the .glb file extension."));
      if (changed()) return;
      const result = await prepareMaterial(job.signal, async () => {
        const output = modelMaterial(maps, atlas ? tileSize : 0, exportFilter);
        try { return await tryExportModelGLB(model, output.material, physical ? metres : 2); }
        finally { output.dispose(); }
      });
      if (!active.current || job.signal.aborted || (sessionKey && sessions.get(sessionKey) !== session)) return;
      if (!result.ok) return reportFileError("material.save", result.error);
      if (changed()) return;
      const buffer = result.value;
      if (native) await invoke("save_material_glb", new Uint8Array(buffer), { headers: { "x-pixelpen-path": encodeURIComponent(path) } });
      else {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([buffer], { type: "model/gltf-binary" }));
        link.download = name; link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      }
      current.saved = last;
      trackSession();
      if (active.current) setNote(native ? t("已保存 GLB 副本", "GLB copy saved") : t("已请求下载 GLB", "GLB download requested"));
    } catch (error) { reportFileError("material.save", error); }
    finally { fileJob.current = null; if (active.current) setBusy(false); }
  }
  function apply(action: "rotate" | "mirrorX" | "mirrorY" | "assign" | "undo" | "redo", target = face) {
    if (busy || !canAssign) return;
    let edit: ModelUVEdit | null | undefined;
    if (action === "undo") edit = undo.pop();
    else if (action === "redo") edit = redo.pop();
    else if (target !== null) {
      edit = editModelFace(model, target, grid, tile, action);
      if (!edit) { setNote(t("这个面的 UV 无法映射到所选格。", "Cannot fit this face's UV to the cell.")); return; }
      if (edit.before.every((v, i) => v === edit!.after[i])) return;
      redo.length = 0;
    }
    if (!edit) return;
    applyModelEdit(model, edit, action === "undo");
    (action === "undo" ? redo : undo).push(edit);
    // A large surface can have many coplanar triangles. Bound history by
    // bytes as well as count, keeping at least the most recent UV edit.
    let bytes = undo.reduce((sum, item) => sum + item.before.byteLength + item.after.byteLength, 0);
    while (undo.length > 1 && (undo.length > 64 || bytes > 16*1024*1024)) {
      const oldest = undo.shift()!;
      current.oldest = oldest;
      bytes -= oldest.before.byteLength + oldest.after.byteLength;
    }
    const uv = model.geometry.getAttribute("uv"), first = model.faces[edit.face][0]*3;
    const u = (uv.getX(first)+uv.getX(first+1)+uv.getX(first+2))/3;
    const v = (uv.getY(first)+uv.getY(first+1)+uv.getY(first+2))/3;
    const pixel = modelPixel({ u, v }, grid);
    setWhere({ face: edit.face, pixel, others: [] });
    trackSession();
    setAllowShared(false); updateUV();
  }
  function locate(pixel: ModelPixel, preferred?: number, additional?: Set<number>) {
    const ids = facesAt.current!(pixel);
    const id = preferred ?? ids.values().next().value ?? null;
    additional?.forEach(other => ids.add(other));
    if (id !== null) ids.delete(id);
    setWhere({ pixel, face: id, others: [...ids] });
    setBlocked(false); setNote("");
  }
  function down(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (busy || drag.current || !renderer.current || event.button > 2) return;
    event.preventDefault();
    const el = event.currentTarget, rect = el.getBoundingClientRect();
    el.focus({ preventScroll: true });
    el.setPointerCapture(event.pointerId);
    const mode = event.button === 1 ? "pan" : event.button === 2 || event.altKey ? "orbit" : event.shiftKey ? "light" : tool;
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    const g: Gesture = { pointer: event.pointerId, tool: mode, x, y, moved: false, tracePoints: "" };
    drag.current = g;
    setNote(""); setBlocked(false);
    if (mode === "paint") {
      g.stroke = { ...modelStroke(grid, facesAt.current!, allowShared), commit: onPaint };
      sample(g, x, y);
    }
  }
  function sample(g: Gesture, x: number, y: number) {
    if (!allowShared && g.stroke!.shared.size) return;
    try {
      const hit = renderer.current!.hit(x, y);
      const result = g.stroke!.sample(hit);
      if (!result.ok) {
        cancel();
        setNote(result.reason === "UV_OUT_OF_RANGE"
          ? t("UV 超出可绘制范围，请先调整面的映射。", "UV out of range. Remap the face before painting.")
          : t("笔画过长，已取消。请分几笔绘制。", "Stroke too long. Try several shorter strokes."));
        return;
      }
      if (hit) g.last = hit;
    } catch (error) {
      cancel();
      recordDiagnostic("material.sample", error);
      errors.current(t("模型采样失败，已取消笔画。请重试或查看诊断信息。", "Model sampling failed. Stroke cancelled. Retry or check diagnostics."));
    }
  }
  function move(event: ReactPointerEvent<HTMLCanvasElement>) {
    const g = drag.current, stage = renderer.current;
    if (!g || g.pointer !== event.pointerId || !stage) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = event.clientX-bounds.left, y = event.clientY-bounds.top, dx = x-g.x, dy = y-g.y;
    if (!dx && !dy) return;
    if (Math.abs(dx)+Math.abs(dy) > 0.5) g.moved = true;
    if (g.tool === "orbit") stage.turn(dx, dy);
    else if (g.tool === "light") stage.moveLight(dx, dy);
    else if (g.tool === "pan") stage.pan(dx, dy);
    else if (g.stroke) {
      const steps = Math.min(2048, Math.ceil(Math.hypot(dx, dy)));
      for (let i = 1; i <= steps && drag.current; i++) sample(g, g.x+dx*i/steps, g.y+dy*i/steps);
      if (!drag.current) return;
      g.tracePoints = g.tracePoints ? g.tracePoints + " " + x + "," + y : g.x + "," + g.y + " " + x + "," + y;
      trace.current?.setAttribute("points", g.tracePoints);
    }
    g.x = x; g.y = y;
  }
  function cancel() {
    drag.current = null; trace.current?.removeAttribute("points");
  }
  function up(event: ReactPointerEvent<HTMLCanvasElement>) {
    move(event);
    const g = drag.current;
    if (!g || g.pointer !== event.pointerId) return;
    cancel();
    if (g.stroke && g.last) {
      const points = g.stroke.finish();
      locate(modelPixel(g.last, grid), g.last.face, g.stroke.shared);
      if (points.length) g.stroke.commit(points, g.stroke.breaks);
      else if (g.stroke.shared.size) setBlocked(true);
    } else if (g.tool === "tile" || g.tool === "pick" || (!g.moved && g.tool === "orbit" && event.button === 0)) {
      const hit = renderer.current?.hit(g.x, g.y);
      if (!hit) { setWhere(null); return; }
      locate(modelPixel(hit, grid), hit.face);
      if (g.tool === "tile") apply("assign", hit.face);
    }
  }

  function cameraControls() {
    // Keep consecutive UV samples in the same view until the stroke ends.
    return drag.current?.stroke ? null : renderer.current;
  }

  const hints = {
    orbit: t("拖动旋转 · 滚轮缩放 · Shift 拖灯", "Drag to orbit · Wheel zoom · Shift for light"),
    light: t("拖动光源 · 右键旋转", "Drag light · Right-drag to orbit"),
    paint: t("拖画可见面 · 右键旋转", "Paint visible faces · Right-drag to orbit"),
    pick: t("点模型定位 · 点缩略图反查", "Pick a face or locate from the UV map"),
    tile: t("点击模型面贴上选中格", "Click a face to apply the selected cell"),
  };
  const sharedCount = where?.others.length ?? 0;
  const assignLabel = t("贴格", "Tile");
  const lightingGroup = t("临时试照", "Lighting preview"), dataGroup = t("单通道 · 无光照", "Unlit channels");
  return <section className="pp-model" aria-label={t("三维材质预览", "3D material preview")}>
    <div className="pp-model-row pp-model-head">
      <VisualSelect<ModelShape> ariaLabel={t("预览模型", "Preview shape")} value={shape}
        size="xs" onChange={changeShape} disabled={busy} options={[
          { value: "plane", label: t("平面", "Plane"), icon: <Scan /> },
          { value: "corner", label: t("墙角", "Corner"), icon: <Boxes /> },
          { value: "box", label: t("盒子", "Box"), icon: <Box /> },
          { value: "sphere", label: t("球体", "Sphere") },
          ...session.entries.has("glb") ? [{ value: "glb" as const, label: "GLB", description: session.entries.get("glb")!.model.name }] : [],
        ]} />
      <VisualSelect<ModelFilter> value={filter} ariaLabel={t("纹理过滤", "Texture filtering")} size="xs"
        onChange={next => { session.filter = next; refresh(); }} options={[
          { value: "nearest", label: t("最近邻", "Nearest") },
          { value: "mipmap", label: "Mipmap", disabled: atlas && tileSize%2 !== 0 },
          { value: "smooth", label: t("平滑", "Smooth"), disabled: atlas },
        ]} />
      <input hidden ref={file} type="file" accept=".glb,model/gltf-binary" onChange={event => {
        const picked = event.target.files?.[0]; event.target.value = ""; void openFile(picked);
      }} />
      <IconButton icon={FolderOpen} title={t("导入静态 GLB（需 UV0）", "Import static GLB with UV0")} disabled={busy}
        click={() => file.current?.click()} />
      <IconButton icon={Download} title={t("保存含贴图和 UV 的 GLB 副本", "Save GLB copy with textures and UVs")}
        disabled={busy} click={() => void saveCopy()} />
      <VisualSelect<ModelInspection> value={inspection} ariaLabel={t("通道检查", "Inspect channels")} size="xs"
        className={"pp-model-inspection" + (inspection !== "lit" ? " is-inspecting" : "")}
        onChange={setInspection} disabled={unavailable} options={[
          { value: "lit", label: t("完整材质", "Full material") },
          { value: "noNormal", label: t("关闭法线", "No normals"), group: lightingGroup },
          { value: "fixedRoughness", label: t("粗糙度 0.5", "Roughness 0.5"), group: lightingGroup },
          { value: "normal", label: t("法线", "Normal"), group: dataGroup },
          { value: "roughness", label: t("粗糙度", "Roughness"), group: dataGroup },
          { value: "metallic", label: t("金属度", "Metallic"), group: dataGroup },
          { value: "ao", label: t("遮蔽", "AO"), group: dataGroup },
        ]} />
    </div>
    <SegmentedControl<Tool> size="xs" fullWidth value={tool} ariaLabel={t("模型工具", "Model tools")}
      onChange={next => { setTool(next); setAllowShared(false); }} disabled={busy || unavailable} options={[
        { value: "orbit", icon: <Orbit />, label: t("旋转", "Orbit") },
        { value: "light", icon: <Sun />, label: t("灯光", "Light") },
        { value: "pick", icon: <MousePointer2 />, label: t("定位", "Pick") },
        { value: "paint", icon: <Paintbrush />, label: t("绘制", "Paint"), disabled: !paintKey },
        ...canAssign ? [{ value: "tile" as const, icon: <Grid2x2 />, label: assignLabel }] : [],
      ]} />
    <div className="pp-model-stage">
      <canvas ref={canvas} tabIndex={0} className="pp-model-canvas" data-mode={tool}
        aria-label={t("模型视图", "Model viewport")} onContextMenu={event => event.preventDefault()}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} onLostPointerCapture={cancel}
        onKeyDown={event => {
          if (!renderer.current) return;
          const stage = cameraControls();
          switch (event.key) {
            case "ArrowLeft": stage?.turn(-8, 0); break;
            case "ArrowRight": stage?.turn(8, 0); break;
            case "ArrowUp": stage?.turn(0, -8); break;
            case "ArrowDown": stage?.turn(0, 8); break;
            case "=": case "+": stage?.zoom(0.82); break;
            case "-": stage?.zoom(1.22); break;
            case "Home": stage?.reset(); break;
            case "Escape": cancel(); setWhere(null); setBlocked(false); break;
            default: return;
          }
          event.preventDefault(); event.stopPropagation();
        }} />
      <svg className="pp-model-trace" aria-hidden><polyline ref={trace} /></svg>
      <div className="pp-model-camera">
        <IconButton icon={ZoomIn} title={t("拉近", "Zoom in")} click={() => cameraControls()?.zoom(0.8)} />
        <IconButton icon={ZoomOut} title={t("拉远", "Zoom out")} click={() => cameraControls()?.zoom(1.25)} />
        <IconButton icon={Focus} title={t("复位镜头与光源", "Reset view and light")} click={() => cameraControls()?.reset()} />
      </div>
      {(shape === "glb" || dirty) && <span className="pp-model-name">{dirty ? "● " : ""}{model.name}</span>}
      {(unavailable || busy) && <div className="pp-model-wait">{unavailable
        ? t("三维视图需要 WebGL 2。", "This view requires WebGL 2.")
        : t("正在处理 GLB…", "Processing GLB…")}</div>}
    </div>
    {!atlas && <div className="pp-model-row pp-model-size">
      {(shape !== "glb" && shape !== "sphere") &&
        <button className="pp-chip" type="button" aria-pressed={units}
          onClick={() => { session.units = !units; refresh(); }}>{t("按米", "Metres")}</button>}
      {physical ? <>
        <ScrubNumber compact value={metres} min={0.1} max={100} step={0.1} unit="m" ariaLabel={t("表面宽度（米）", "Surface width (m)")}
          onChange={value => { session.metres = value; refresh(); }} />
        <ScrubNumber compact value={density} min={1} max={4096} unit="px/m" ariaLabel={t("每米像素数", "Pixels per metre")}
          onChange={value => { session.density = value; refresh(); }} />
        <span className="pp-model-count mono" title={t("水平重复次数", "Horizontal repeats")}>{+count.x.toFixed(2)}×</span>
      </> : <ScrubNumber compact label={t("平铺", "Repeat")} value={repeat} min={0.25} max={64} step={0.25} unit="×"
        onChange={value => { session.repeat = value; refresh(); }} />}
    </div>}
    {canAssign && <div className="pp-model-row pp-model-faces">
      <button type="button" className="pp-panel-btn" disabled={face === null || busy} onClick={() => apply("assign")}>
        {assignLabel} {tile+1}
      </button>
      <IconButton icon={RotateCw} title={t("纹理顺时针旋转 90°", "Rotate texture 90° clockwise")} disabled={face === null || busy} click={() => apply("rotate")} />
      <IconButton icon={FlipHorizontal2} title={t("水平镜像", "Mirror horizontally")} disabled={face === null || busy} click={() => apply("mirrorX")} />
      <IconButton icon={FlipVertical2} title={t("垂直镜像", "Mirror vertically")} disabled={face === null || busy} click={() => apply("mirrorY")} />
      <span className="spacer" />
      <IconButton icon={Undo2} title={t("撤销 UV 编辑", "Undo UV edit")} disabled={!undo.length || busy} click={() => apply("undo")} />
      <IconButton icon={Redo2} title={t("重做 UV 编辑", "Redo UV edit")} disabled={!redo.length || busy} click={() => apply("redo")} />
    </div>}
    <div className="pp-model-info">
      <button className="pp-model-map" type="button" aria-label={t("从贴图定位模型面", "Locate faces from UV map")}
        style={{ aspectRatio: width/height, width: 58 * Math.min(1, width/height) }}
        onClick={event => {
          const box = event.currentTarget.getBoundingClientRect();
          locate({ x: Math.max(0, Math.min(width-1, Math.floor((event.clientX-box.left)/box.width*width))),
            y: Math.max(0, Math.min(height-1, Math.floor((event.clientY-box.top)/box.height*height))) });
        }}>
        <canvas width={width} height={height} ref={thumb} />
        {where && <i style={{ left: (where.pixel.x+0.5)/width*100+"%", top: (where.pixel.y+0.5)/height*100+"%" }} />}
      </button>
      <div className="pp-model-details" role="status" aria-live="polite">
        <span className="pp-model-readout">{where
          ? (face === null ? t("未引用", "Unused") : t("面 ", "Face ") + (face+1)) + " · X " + where.pixel.x + "  Y " + where.pixel.y
          : t("贴图", "Texture") + " · " + width + " × " + height}
          {dirty && <strong>{t("UV 未存", "UV unsaved")}</strong>}</span>
        {note || (blocked ? <strong>{t("已拦截共享笔画", "Shared stroke blocked")}</strong> : hints[tool])}
        {(!!sharedCount || allowShared) && <span className="pp-model-share">
          {!!sharedCount && <strong>{t("另有 " + sharedCount + " 个共享面", sharedCount + " other faces")}</strong>}
          {tool === "paint" && <label><input type="checkbox" checked={allowShared} onChange={event => {
            setAllowShared(event.target.checked); setBlocked(false);
          }} />{t("允许共享", "Paint shared")}</label>}
        </span>}
      </div>
    </div>
  </section>;
}

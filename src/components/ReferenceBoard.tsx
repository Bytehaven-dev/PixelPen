import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { ClipboardPaste, FlipHorizontal2, FolderOpen, Minus, Pipette, Plus, X } from "lucide-react";
import { decodeLocalImage } from "../Artwork";
import { formatColor, packRgba } from "../core/palette/color";
import type { Pixels } from "../core/types";
import { label } from "../ui";

export type ReferenceBoardProps = {
  open: boolean;
  onClose: () => void;
  onPickColor: (hex: string, secondary: boolean) => void;
};

type RefImageData = {
  name: string;
  width: number;
  height: number;
  pixels: Pixels;
};

export function ReferenceBoard({ open, onClose, onPickColor }: ReferenceBoardProps) {
  const [image, setImage] = useState<RefImageData | null>(null);
  const [pos, setPos] = useState({ x: 56, y: 52 });
  const [box, setBox] = useState({ w: 272, h: 236 });
  const [zoom, setZoom] = useState(1);
  const [opacity, setOpacity] = useState(95);
  const [flipH, setFlipH] = useState(false);
  const [pickMode, setPickMode] = useState(false);
  const [pickedHint, setPickedHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const dragRef = useRef<{ kind: "move" | "resize"; id: number; startX: number; startY: number; origX: number; origY: number; origW: number; origH: number } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !image) return;
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.putImageData(new ImageData(new Uint8ClampedArray(image.pixels), image.width, image.height), 0, 0);
  }, [image]);

  async function loadBlob(blob: Blob, name = "Clipboard") {
    setError(null);
    try {
      const decoded = await decodeLocalImage(blob);
      setImage({ name, ...decoded });
      setZoom(1);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function pasteClipboard() {
    setError(null);
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.read !== "function") {
        setError(label("当前环境不支持直接读取剪贴板图片，请点击打开图片或按 Ctrl+V 粘贴。", "Clipboard read unavailable — click Open or press Ctrl+V."));
        return;
      }
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find((type) => type.startsWith("image/"));
        if (imgType) {
          await loadBlob(await item.getType(imgType), label("剪贴板参考图", "Clipboard image"));
          return;
        }
      }
      setError(label("剪贴板中未找到图片。", "No image found in clipboard."));
    } catch (err) {
      setError(err instanceof Error ? err.message : label("读取剪贴板失败。", "Failed to read clipboard."));
    }
  }

  useEffect(() => {
    if (!open) return;
    const onPaste = (event: ClipboardEvent) => {
      const files = event.clipboardData?.files;
      const imgFile = files && [...files].find((f) => f.type.startsWith("image/"));
      if (imgFile) {
        event.preventDefault();
        void loadBlob(imgFile, imgFile.name || label("剪贴板参考图", "Clipboard image"));
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [open]);

  if (!open) return null;

  function startDrag(kind: "move" | "resize", event: ReactPointerEvent<HTMLElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      kind,
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origX: pos.x,
      origY: pos.y,
      origW: box.w,
      origH: box.h,
    };
  }

  function onDragMove(event: ReactPointerEvent<HTMLElement>) {
    const d = dragRef.current;
    if (!d || d.id !== event.pointerId) return;
    const dx = event.clientX - d.startX;
    const dy = event.clientY - d.startY;
    if (d.kind === "move") {
      setPos({ x: Math.max(32, d.origX + dx), y: Math.max(28, d.origY + dy) });
    } else {
      setBox({
        w: Math.max(228, Math.min(560, Math.round(d.origW + dx))),
        h: Math.max(168, Math.min(520, Math.round(d.origH + dy))),
      });
    }
  }

  function endDrag(event: ReactPointerEvent<HTMLElement>) {
    const d = dragRef.current;
    if (!d || d.id !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  function sampleFromCanvas(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!image || (!event.altKey && !pickMode)) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    let nx = (event.clientX - rect.left) / rect.width;
    const ny = (event.clientY - rect.top) / rect.height;
    if (flipH) nx = 1 - nx;
    const px = Math.max(0, Math.min(image.width - 1, Math.floor(nx * image.width)));
    const py = Math.max(0, Math.min(image.height - 1, Math.floor(ny * image.height)));
    const o = (py * image.width + px) * 4;
    const hex = formatColor(packRgba(image.pixels[o], image.pixels[o + 1], image.pixels[o + 2], image.pixels[o + 3] || 255));
    onPickColor(hex, event.button === 2);
    setPickedHint(hex);
    window.setTimeout(() => setPickedHint((curr) => (curr === hex ? null : curr)), 1400);
  }

  return (
    <aside
      className="ref-board"
      aria-label={label("悬浮参考图板", "Floating reference board")}
      style={{ left: pos.x, top: pos.y, width: box.w, height: box.h, opacity: opacity / 100 }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (f) void loadBlob(f, f.name);
        }}
      />
      <header
        className="ref-board-head"
        onPointerDown={(e) => startDrag("move", e)}
        onPointerMove={onDragMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <span className="ref-board-title pp-ellipsis">
          {image ? image.name : label("参考图板", "Reference")}
        </span>
        {pickedHint && <span className="ref-board-picked mono">{pickedHint}</span>}
        <div className="ref-board-actions" onPointerDown={(e) => e.stopPropagation()}>
          <button type="button" className="icon-button" data-tip={label("打开图片", "Open image")} aria-label={label("打开图片", "Open image")} onClick={() => fileRef.current?.click()}>
            <FolderOpen aria-hidden />
          </button>
          <button type="button" className="icon-button" data-tip={label("粘贴剪贴板图片", "Paste image")} aria-label={label("粘贴剪贴板图片", "Paste image")} onClick={() => void pasteClipboard()}>
            <ClipboardPaste aria-hidden />
          </button>
          <button type="button" className="icon-button" aria-pressed={flipH} data-tip={label("水平镜像", "Flip horizontally")} aria-label={label("水平镜像", "Flip horizontally")} onClick={() => setFlipH((v) => !v)}>
            <FlipHorizontal2 aria-hidden />
          </button>
          <button type="button" className="icon-button" aria-pressed={pickMode} data-tip={label("直接吸色模式（也可 Alt+单击）", "Pick color (or Alt+Click)")} aria-label={label("吸色模式", "Pick color mode")} onClick={() => setPickMode((v) => !v)}>
            <Pipette aria-hidden />
          </button>
          <button type="button" className="icon-button" data-tip={label("关闭参考图板", "Close reference board")} aria-label={label("关闭参考图板", "Close reference board")} onClick={onClose}>
            <X aria-hidden />
          </button>
        </div>
      </header>
      <div
        className="ref-board-body checker checker-slate"
        onWheel={(e) => {
          if (!image) return;
          e.preventDefault();
          setZoom((z) => Math.max(0.25, Math.min(8, Number((z * (e.deltaY < 0 ? 1.15 : 0.87)).toFixed(2)))));
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const f = [...e.dataTransfer.files].find((file) => file.type.startsWith("image/"));
          if (f) void loadBlob(f, f.name);
        }}
      >
        {image ? (
          <canvas
            ref={canvasRef}
            className="ref-board-canvas"
            style={{
              width: zoom === 1 ? undefined : Math.round(image.width * zoom),
              height: zoom === 1 ? undefined : Math.round(image.height * zoom),
              transform: flipH ? "scaleX(-1)" : undefined,
              cursor: pickMode ? "crosshair" : "default",
            }}
            onContextMenu={(e) => e.preventDefault()}
            onPointerDown={sampleFromCanvas}
          />
        ) : (
          <div className="ref-board-empty">
            <p>{label("拖入、打开或 Ctrl+V 粘贴参考图", "Drop, open, or press Ctrl+V to paste")}</p>
            <span>{label("Alt+单击可直接吸色", "Alt+Click samples color directly")}</span>
            {error && <p className="field-error">{error}</p>}
          </div>
        )}
      </div>
      <footer className="ref-board-foot">
        <button type="button" className="icon-button" data-tip={label("缩小参考图", "Zoom out")} aria-label={label("缩小", "Zoom out")} onClick={() => setZoom((z) => Math.max(0.25, Number((z * 0.8).toFixed(2))))}>
          <Minus aria-hidden />
        </button>
        <span className="mono ref-board-zoom">{Math.round(zoom * 100)}%</span>
        <button type="button" className="icon-button" data-tip={label("放大参考图", "Zoom in")} aria-label={label("放大", "Zoom in")} onClick={() => setZoom((z) => Math.min(8, Number((z * 1.25).toFixed(2))))}>
          <Plus aria-hidden />
        </button>
        <input
          type="range"
          className="ref-board-opacity"
          min={25}
          max={100}
          value={opacity}
          aria-label={label("参考图板不透明度", "Reference board opacity")}
          data-tip={label(`不透明度 ${opacity}%`, `Opacity ${opacity}%`)}
          onChange={(e) => setOpacity(e.currentTarget.valueAsNumber)}
        />
        <span
          className="ref-board-resize"
          aria-hidden="true"
          onPointerDown={(e) => startDrag("resize", e)}
          onPointerMove={onDragMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        />
      </footer>
    </aside>
  );
}

export default ReferenceBoard;

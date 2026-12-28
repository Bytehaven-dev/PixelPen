import { filterCommandItems } from "./commandPalette";
import type { CommandPaletteItem } from "./commandPalette";
import { layerOrder } from "./layers/multi";
import { layerAncestors, isLayerEffectivelyVisible } from "./layers/tree";
import type { Locale } from "./settings";
import type { PixelDocument } from "./types";

export type PaletteMode = "commands" | "navigate";
export type PaletteKind = "command" | "tool" | "macro" | "project" | "layer" | "tag" | "frame";
export type PaletteFilter = "all" | "marked" | PaletteKind;

export type PaletteEntry = CommandPaletteItem & {
  kind: PaletteKind;
  detail?: string;
  frameNumber?: number;
  annotated?: boolean;
};

export type Destination =
  | { kind: "tag"; index: number; tagId: string; color: string }
  | { kind: "frame"; index: number; annotated: boolean; frameNumber: number }
  | { kind: "layer"; index: number; layerId: string; path: string; state: string };

export type NavigationItem = Omit<PaletteEntry, "run"> & Destination;

export function navigationItems(doc: PixelDocument, selectedTag: string | null, locale: Locale): NavigationItem[] {
  const t = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const items: NavigationItem[] = [];
  const names = {
    raster: t("像素图层", "Raster"), group: t("图层组", "Group"),
    tilemap: t("瓦片地图", "Tilemap"), reference: t("参考图", "Reference"),
  };
  for (const tag of doc.tags) {
    items.push({ id: "tag:" + tag.id, kind: "tag", tagId: tag.id, title: tag.name, color: tag.color,
      category: t("动画标签", "Tag"), index: tag.from, checked: selectedTag === tag.id,
      detail: t("第 ", "Frames ") + (tag.from + 1) + "–" + (tag.to + 1) + t(" 帧", "") });
  }
  for (const layer of layerOrder(doc.layers, true)) {
    const position = doc.layers.indexOf(layer);
    const chain = layerAncestors(doc.layers, position);
    const path = chain.slice(1).reverse().map((item) => item.name).join(" / ");
    const state = [names[layer.kind], isLayerEffectivelyVisible(doc.layers, position) ? "" : t("隐藏", "Hidden"),
      chain.some((item) => item.locked) ? t("锁定", "Locked") : ""].filter(Boolean).join(" · ");
    items.push({ id: "layer:" + layer.id, kind: "layer", layerId: layer.id, title: layer.name, path, state,
      category: names[layer.kind], detail: path || state, keywords: path + " " + state, checked: position === doc.activeLayer,
      index: doc.activeFrame });
  }
  doc.frames.forEach((frame, index) => {
    const note = frame.marker === undefined ? "" : frame.marker.trim() || t("已标记", "Marked");
    const events = frame.events.map((event) => event.name).join(" / ");
    const detail = [note, events].filter(Boolean).join(" · ");
    items.push({ id: "frame:" + frame.id, kind: "frame", index, frameNumber: index + 1,
      annotated: frame.marker !== undefined || frame.events.length > 0,
      category: note ? t("标记", "Marker") : events ? t("事件", "Event") : t("帧", "Frame"),
      title: t("第 " + (index + 1) + " 帧", "Frame " + (index + 1)), checked: index === doc.activeFrame,
      detail: detail || frame.durationMs + " ms", keywords: detail });
  });
  return items;
}

export const paletteScopes: Record<PaletteMode, readonly PaletteFilter[]> = {
  commands: ["all", "command", "tool", "macro", "project"],
  navigate: ["all", "layer", "tag", "frame", "marked", "project"],
};

export function inScope(entry: PaletteEntry, scope: PaletteFilter) {
  return scope === "all" || entry.kind === scope || (scope === "marked" && !!entry.annotated);
}

export function filterPalette<T extends PaletteEntry>(items: readonly T[], scope: PaletteFilter, query: string, mode: PaletteMode,
  options: { boundShortcut?: string; includeDisabled?: boolean } = {}): T[] {
  const text = query.trim();
  const direct = mode === "navigate" && (scope === "all" || scope === "frame" || scope === "marked")
    && /^#?\d+$/.test(text) ? Number(text.replace(/^#/, "")) : null;
  if (direct !== null) return items.filter((entry) => inScope(entry, scope) && !entry.disabled && entry.frameNumber === direct);
  return filterCommandItems(items, text, { ...options, inScope: entry => inScope(entry, scope), navigation: mode === "navigate" });
}

export const RESULT_HEIGHT = 38;
export function paletteWindow(count: number, scrollTop: number, height: number) {
  const overscan = 3;
  const first = Math.max(0, Math.floor(scrollTop / RESULT_HEIGHT) - overscan);
  const last = Math.min(count, Math.ceil((scrollTop + height) / RESULT_HEIGHT) + overscan);
  return { first: Math.min(first, last), last };
}

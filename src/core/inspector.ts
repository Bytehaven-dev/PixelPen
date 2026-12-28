export type InspectorTab = "paint" | "engine" | "tile" | "light";
export type InspectorPositions = Map<InspectorTab | "colors", number | "autotile" | "slice9">;
export type InspectorChoice = {
  /** The user's last explicit page. Temporary task pages never replace it. */
  inspector: InspectorTab;
  inspectMap?: boolean;
};

export function inspectorPage(view: InspectorChoice, follow: boolean, annotating: boolean, onMap: boolean): InspectorTab {
  if (follow && annotating) return "engine";
  if (follow && onMap && view.inspectMap) return "tile";
  return view.inspector;
}

export type Layout = {
  width: number; timeline: number; layers: number; preview: number;
  collapseTimeline: boolean; hidePreview: boolean; hidePicker: boolean; hidePalette: boolean; pinned: boolean; maximize: boolean;
};

export const limits = { width: [216, 520], layers: [156, 760], preview: [48, 440], timeline: [132, 420] };
export function clampSize(key: keyof typeof limits, value: number) {
  const [min, max] = limits[key];
  return Math.round(Math.max(min, Math.min(value, max)));
}

const presets = {
  standard: {},
  drawing: { width: 308, timeline: 148, hidePreview: true, layers: 296 },
  animation: { width: 300, timeline: 248, preview: 152, hidePicker: true, hidePalette: true, layers: 278 },
  scene: { width: 336, timeline: 148, hidePreview: true },
} satisfies Record<string, Partial<Layout>>;
export type LayoutPreset = keyof typeof presets;
type LayoutState = {
  layout: Layout;
  preset: LayoutPreset;
  saved: Partial<Record<LayoutPreset, Layout>>;
  followInspector: boolean;
};

export function defaultLayout(height: number, preset: LayoutPreset = "standard"): Layout {
  // Zero sizes use the intrinsic layout until the first resize.
  return { width: 0, timeline: height < 690 ? 143 : 171, layers: 0, preview: 0,
    collapseTimeline: false, hidePreview: height < 650, hidePicker: false, hidePalette: false, pinned: true, maximize: false,
    ...presets[preset] };
}

function readLayout(data: unknown, height: number, preset: LayoutPreset) {
  const base = defaultLayout(height, preset);
  if (!data || typeof data !== "object") return base;
  const fields = data as Partial<Layout>;
  for (const key of ["width", "layers", "preview", "timeline"] as const) {
    const value = fields[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (key !== "timeline" && value === 0) base[key] = 0;
    else if (value > 0) base[key] = clampSize(key, value);
  }
  for (const key of ["collapseTimeline", "hidePreview", "hidePalette", "hidePicker", "pinned", "maximize"] as const) {
    if (typeof fields[key] === "boolean") base[key] = fields[key];
  }
  return base;
}

export function readWorkspace(value: unknown, height: number): LayoutState {
  const data = (value ?? {}) as Partial<LayoutState>;
  const preset = typeof data.preset === "string" && Object.hasOwn(presets, data.preset) ? data.preset : "standard";
  const saved: LayoutState["saved"] = {};
  for (const name of Object.keys(presets) as LayoutPreset[]) {
    const item = data.saved?.[name];
    if (item && name !== preset) saved[name] = readLayout(item, height, name);
  }
  // Keep reading v1 settings, where the active layout was stored at the top level.
  return { layout: readLayout(value, height, preset), preset, saved, followInspector: data.followInspector !== false };
}

export function selectLayout(state: LayoutState, preset: LayoutPreset, height: number): LayoutState {
  if (preset === state.preset) return state;
  const saved = { ...state.saved, [state.preset]: state.layout };
  const layout = saved[preset] ?? defaultLayout(height, preset);
  delete saved[preset];
  return { ...state, layout, preset, saved };
}

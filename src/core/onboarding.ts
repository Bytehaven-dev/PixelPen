import type { ShortcutId } from "../shortcuts";

export type TourPlacement = "center" | "right" | "left" | "top" | "bottom";

export type TourRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type TourTip = {
  command?: ShortcutId;
  keyZh?: string;
  keyEn?: string;
  zh: string;
  en: string;
};

export type TourStep = {
  id: string;
  /** CSS selector for the spotlighted UI region, or null for a centered welcome card. */
  selector: string | null;
  placement: TourPlacement;
  /** Outward spotlight padding in px (0 for full-edge docked panels, 4 for compact buttons/bars). */
  spotlightPadding?: number;
  /** Optional border-radius override for the spotlight ring (e.g. 999 for pill buttons). */
  spotlightRadius?: number;
  titleZh: string;
  titleEn: string;
  summaryZh: string;
  summaryEn: string;
  tips: readonly TourTip[];
};

export const FIRST_RUN: TourStep = {
  id: "start", selector: null, placement: "center",
  titleZh: "欢迎来到 PixelPen", titleEn: "Welcome to PixelPen",
  summaryZh: "用示例副本给围巾换色、播放动画、导出 PNG。",
  summaryEn: "Recolor the scarf in a sample copy, play the animation, then export a PNG.",
  tips: [],
};

export const HOME_TOUR_STEPS: readonly TourStep[] = [
  {
    id: "new", selector: ".project-home-action.primary", placement: "bottom",
    titleZh: "新建工程", titleEn: "New project",
    summaryZh: "给作品命名，按像素设置画布宽高。",
    summaryEn: "Name your project and set the canvas size in pixels.",
    tips: [],
  },
  {
    id: "open", selector: ".project-home-action.secondary", placement: "bottom",
    titleZh: "打开或导入", titleEn: "Open or import",
    summaryZh: "打开 PXP 工程，或导入 PNG、GIF 和 Aseprite 文件。",
    summaryEn: "Open a PXP project or import a PNG, GIF or Aseprite file.",
    tips: [],
  },
  {
    id: "quick", selector: ".project-home-template-grid .pp-template-card", placement: "left",
    titleZh: "从模板开始", titleEn: "Start from a template",
    summaryZh: "点「空白画布」新建 32×32 工程，也可选瓦片或界面模板。",
    summaryEn: "Pick a 32×32 blank canvas or a tile or UI template.",
    tips: [],
  },
  {
    id: "samples", selector: ".sample-fox, .project-home-recent:has(.project-home-recent-list) .sample-switch", placement: "right",
    titleZh: "用「林间邮差」跟练", titleEn: "Practice with Forest Courier",
    summaryZh: "用副本给围巾换色、播放动画，导出当前帧 PNG。",
    summaryEn: "Recolor the scarf in a copy, play the animation and export the current frame as a PNG.",
    tips: [],
  },
];

export const ONBOARDING_STEPS: readonly TourStep[] = [
  {
    id: "welcome",
    selector: null,
    placement: "center",
    titleZh: "移动和缩放画布",
    titleEn: "Pan and zoom",
    summaryZh: "用平移工具拖动画布，用滚轮缩放。",
    summaryEn: "Drag with the Pan tool to move the canvas. Scroll to zoom.",
    tips: [
      { command: "pan", zh: "按住并拖动可临时平移画布", en: "Hold and drag to pan temporarily" },
      { command: "fit", zh: "让画布适应窗口", en: "Fit the canvas to the window" },
      { command: "focus", zh: "切换专注模式，隐藏或恢复面板", en: "Toggle focus mode to hide or show panels" },
    ],
  },
  {
    id: "main-menu",
    selector: '[data-tour="main-menu"]',
    placement: "bottom",
    spotlightPadding: 4,
    spotlightRadius: 10,
    titleZh: "查找命令",
    titleEn: "Find a command",
    summaryZh: "在「画布」里调整尺寸，在「滤镜」里添加描边。",
    summaryEn: "Use Canvas to resize your work or Filters to add an outline.",
    tips: [
      { command: "commandPalette", zh: "按名称或快捷键搜索命令和工具", en: "Search commands and tools by name or shortcut" },
      { command: "quickNavigate", zh: "按帧号、图层名或标签定位", en: "Jump to a frame, layer or tag" },
    ],
  },
  {
    id: "tools",
    selector: ".rail",
    placement: "right",
    spotlightPadding: 0,
    spotlightRadius: 8,
    titleZh: "切换绘制工具",
    titleEn: "Switch drawing tools",
    summaryZh: "点工具右下角展开同组工具，重复按同一快捷键可轮换。",
    summaryEn: "Click a tool’s lower-right corner to see its group. Press its shortcut again to cycle through tools.",
    tips: [
      { keyZh: "Shift+单击", keyEn: "Shift+Click", zh: "用铅笔或橡皮从上一笔末端连直线", en: "Extend the last Pencil or Eraser stroke in a straight line" },
      { keyZh: "Alt+单击", keyEn: "Alt+Click", zh: "临时吸色，松开后继续画", en: "Sample a color without switching tools" },
    ],
  },
  {
    id: "canvas-actions",
    selector: ".canvas-actions",
    placement: "bottom",
    spotlightPadding: 4,
    spotlightRadius: 10,
    titleZh: "对齐与校对",
    titleEn: "Align and compare",
    summaryZh: "从上方或左侧标尺拖出参考线，拖到画布外即可删除。",
    summaryEn: "Drag a guide from either ruler. Drag it off the canvas to remove it.",
    tips: [
      { zh: "用帧差异高亮对比上一帧。青色表示新增或修改，红色表示移除。", en: "Frame diff compares with the previous frame. Cyan marks new or changed pixels and red marks removals." },
      { zh: "把图片拖入悬浮参考图板，按住 Alt 单击吸色。", en: "Drag an image onto the reference board. Alt+click to sample a color." },
    ],
  },
  {
    id: "tool-controls",
    selector: ".controls",
    placement: "top",
    spotlightPadding: 4,
    spotlightRadius: 16,
    titleZh: "调整工具参数",
    titleEn: "Adjust tool settings",
    summaryZh: "操作条会随工具切换，可在偏好设置里更改停靠位置。",
    summaryEn: "This bar adapts to the tool. Move it in Preferences.",
    tips: [
      { zh: "笔宽为 1 px 时，开启「像素完美」可清理多余的拐点。", en: "At 1 px, enable Pixel perfect to clean up corners." },
    ],
  },
  {
    id: "timeline",
    selector: ".timeline-host .pp-timeline:not([data-collapsed])",
    placement: "top",
    spotlightPadding: 0,
    spotlightRadius: 8,
    titleZh: "在时间轴编辑动画",
    titleEn: "Edit the timeline",
    summaryZh: "拖动帧调整顺序，点播放预览动画。",
    summaryEn: "Drag frames to reorder them. Press Play to preview.",
    tips: [
      { keyZh: "Shift+单击", keyEn: "Shift+Click", zh: "选中多帧，批量调整时长或反转顺序", en: "Select frames to retime or reverse" },
      { zh: "选中连续帧后，点「补间」生成逐帧位移。", en: "Select consecutive frames and choose Tween to move artwork in whole pixels." },
    ],
  },
  {
    id: "inspector",
    selector: ".inspector:not(.layers-maximized)",
    placement: "left",
    spotlightPadding: 0,
    spotlightRadius: 8,
    titleZh: "在检查器联动改色",
    titleEn: "Recolor matching pixels",
    summaryZh: "在「绘制」页选择默认皮肤，双击调色板色块编辑颜色。",
    summaryEn: "In Drawing, select the default skin and double-click a palette swatch.",
    tips: [
      { zh: "开启同色像素替换后，可选当前帧或全部帧。调色板由所有帧共用。", en: "Replace matching pixels in the current frame or all frames. The palette is shared across frames." },
    ],
  },
  {
    id: "hub-and-slicer",
    selector: '[data-tour="project-hub"]',
    placement: "bottom",
    spotlightPadding: 4,
    spotlightRadius: 10,
    titleZh: "管理项目资产",
    titleEn: "Manage project assets",
    summaryZh: "打开「资产质检」，检查当前工程的画布尺寸、动画标签和判定框。",
    summaryEn: "Open Asset lint to check canvas dimensions, animation tags and hitboxes in this project.",
    tips: [
      { zh: "要把精灵表切成动画帧，选「文件 → 导入精灵表」，再选固定网格或智能识别。", en: "To split a sheet into frames, choose File → Import sprite sheet, then Grid or Smart detect." },
    ],
  },
  {
    id: "export",
    selector: '[data-tour="export-btn"]',
    placement: "bottom",
    spotlightPadding: 4,
    spotlightRadius: 999,
    titleZh: "预览并导出",
    titleEn: "Preview and export",
    summaryZh: "选好格式和帧范围，预览图集排布和显存估算。",
    summaryEn: "Choose a format and frame range to preview the atlas layout and estimated memory use.",
    tips: [
      { zh: "导出前打开「输出清单」，核对文件路径、尺寸和同名冲突。", en: "Before exporting, open Output files to check paths, dimensions and name conflicts." },
    ],
  },
];

/**
 * Computes a viewport-clamped spotlight rectangle around a measured DOM element.
 * Clamps all four edges independently before deriving width/height so edge clamping
 * never shifts the opposite edge or desynchronizes centering.
 */
export function computeSpotlightRect(
  raw: { left: number; top: number; width: number; height: number },
  viewportWidth: number,
  viewportHeight: number,
  padding = 4,
  minEdge = 2,
): TourRect {
  const left = Math.max(minEdge, Math.floor(raw.left - padding));
  const top = Math.max(minEdge, Math.floor(raw.top - padding));
  const right = Math.min(viewportWidth - minEdge, Math.ceil(raw.left + raw.width + padding));
  const bottom = Math.min(viewportHeight - minEdge, Math.ceil(raw.top + raw.height + padding));
  return {
    x: left,
    y: top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  };
}

export type PopoverPosition = {
  left: number;
  top: number;
  actualPlacement: TourPlacement;
};

/**
 * Computes a viewport-clamped position for the onboarding popover relative to a spotlight rect,
 * automatically flipping if the preferred edge lacks room.
 */
export function computeTourPopoverPosition(
  target: TourRect | null,
  cardWidth: number,
  cardHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  preferred: TourPlacement,
  gap = 14,
  margin = 14,
): PopoverPosition {
  const clampX = (x: number) => Math.max(margin, Math.min(viewportWidth - cardWidth - margin, Math.round(x)));
  const clampY = (y: number) => Math.max(margin, Math.min(viewportHeight - cardHeight - margin, Math.round(y)));

  if (!target || preferred === "center") {
    return {
      left: clampX((viewportWidth - cardWidth) / 2),
      top: clampY((viewportHeight - cardHeight) / 2),
      actualPlacement: "center",
    };
  }

  const fits = (side: Exclude<TourPlacement, "center">) => {
    if (side === "right") return target.x + target.width + gap + cardWidth + margin <= viewportWidth;
    if (side === "left") return target.x - gap - cardWidth >= margin;
    if (side === "bottom") return target.y + target.height + gap + cardHeight + margin <= viewportHeight;
    return target.y - gap - cardHeight >= margin;
  };

  const fallbackOrder: Record<Exclude<TourPlacement, "center">, readonly Exclude<TourPlacement, "center">[]> = {
    right: ["right", "left", "bottom", "top"],
    left: ["left", "right", "bottom", "top"],
    bottom: ["bottom", "top", "left", "right"],
    top: ["top", "bottom", "left", "right"],
  };

  const chosen = fallbackOrder[preferred].find(fits) ?? preferred;
  const cx = target.x + target.width / 2 - cardWidth / 2;
  const cy = target.y + target.height / 2 - cardHeight / 2;

  if (chosen === "right") {
    return { left: clampX(target.x + target.width + gap), top: clampY(cy), actualPlacement: "right" };
  }
  if (chosen === "left") {
    return { left: clampX(target.x - gap - cardWidth), top: clampY(cy), actualPlacement: "left" };
  }
  if (chosen === "bottom") {
    return { left: clampX(cx), top: clampY(target.y + target.height + gap), actualPlacement: "bottom" };
  }
  return { left: clampX(cx), top: clampY(target.y - gap - cardHeight), actualPlacement: "top" };
}

export type SplashDockTransform = {
  dx: number;
  dy: number;
  scale: number;
};

/**
 * Computes the exact GPU translate3d + scale delta to fly a centered splash logo
 * (`baseSize × baseSize`) seamlessly onto a target logo rect (e.g. `.titlebar-brand img`).
 */
export function computeSplashDockTransform(
  viewportWidth: number,
  viewportHeight: number,
  target: TourRect | null,
  baseSize = 72,
): SplashDockTransform {
  const safeBase = Math.max(1, baseSize);
  const startCx = viewportWidth / 2;
  const startCy = viewportHeight / 2;
  const rect = target ?? { x: 17, y: 12, width: 16, height: 16 };
  const endCx = rect.x + rect.width / 2;
  const endCy = rect.y + rect.height / 2;
  return {
    dx: Number((endCx - startCx).toFixed(2)),
    dy: Number((endCy - startCy).toFixed(2)),
    scale: Number((Math.max(4, rect.width) / safeBase).toFixed(4)),
  };
}

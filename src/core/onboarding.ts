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
  scene?: string;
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

export const HOME_TOUR_STEPS: readonly TourStep[] = [
  {
    id: "new", selector: ".project-home-action.primary", placement: "bottom",
    titleZh: "新建工程", titleEn: "New project",
    summaryZh: "先定画布大小。第一次画小图标，可以从 32×32 像素开始。",
    summaryEn: "Choose a canvas size. For your first small icon, try 32×32 pixels.",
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
    summaryZh: "选「空白画布」直接起稿，做地图或界面可以选对应模板。",
    summaryEn: "Start with a blank canvas, or pick a tilemap or UI template.",
    tips: [],
  },
  {
    id: "samples", selector: ".sample-fox, .project-home-recent:has(.project-home-recent-list) .sample-switch", placement: "right",
    titleZh: "打开「林间邮差」", titleEn: "Open Forest Courier",
    summaryZh: "用示例副本熟悉编辑器，或跟着给狐狸换色、播放动画。",
    summaryEn: "Explore the editor or try recoloring a sample copy.",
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
    summaryZh: "滚轮放大笔尖附近的像素，缩小就能看整体。",
    summaryEn: "Scroll to zoom in around the pointer or out to see the whole piece.",
    tips: [
      { command: "pan", zh: "按住并拖动可临时平移画布", en: "Hold and drag to pan temporarily" },
      { command: "fit", zh: "让画布适应窗口", en: "Fit the canvas to the window" },
      { command: "focus", zh: "切换专注模式，隐藏或恢复面板", en: "Toggle focus mode to hide or show panels" },
    ],
  },
  {
    id: "main-menu",
    selector: '[data-tour="command-search"]',
    placement: "bottom",
    spotlightPadding: 4,
    spotlightRadius: 10,
    titleZh: "查找命令",
    titleEn: "Find a command",
    summaryZh: "找不到菜单里的命令？点放大镜，搜一下「描边」。",
    summaryEn: "Click the magnifying glass and search for “outline” to find it in the menus.",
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
      { zh: "对比上一帧时，青色标出新增或修改，红色标出移除。", en: "Frame diff shows added or changed pixels in cyan and removed pixels in red." },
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
    summaryZh: "点播放预览动画。暂停后开启洋葱皮，默认只叠加上一帧。要同时看前后帧，在洋葱皮设置里选「前后对照」。",
    summaryEn: "Press Play to preview. When paused, onion skin defaults to the previous frame. Choose Both in its settings to include the next.",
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
    titleZh: "在调色板里换色",
    titleEn: "Try a new palette",
    summaryZh: "在「绘制」页切换配色皮肤，或双击色块修改颜色。",
    summaryEn: "In Drawing, switch palette skins or double-click a swatch to edit it.",
    tips: [
      { zh: "选「默认皮肤」并打开「联动改色」，可替换当前帧或全部帧的同色像素。", en: "Use Live recolor on the default skin to replace matching pixels in one frame or all frames." },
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
    summaryZh: "用「资产质检」检查画布尺寸、动画标签和判定框。",
    summaryEn: "Use Asset lint to check canvas dimensions, animation tags and hitboxes.",
    tips: [
      { zh: "「文件 → 导入与模板 → 导入精灵表」可以把一张图切成多帧。", en: "Use File → Import & templates → Import sprite sheet to split a sheet into frames." },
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

export const MATERIAL_ONBOARDING_STEPS: readonly TourStep[] = ONBOARDING_STEPS.map(step => step.id === "export" ? {
  ...step,
  scene: "material-export",
  titleZh: "导出 3D 材质",
  titleEn: "Export 3D material",
  summaryZh: "填写材质名称，预览底色、法线等四张贴图，再导出材质。",
  summaryEn: "Name the material and preview the four texture maps before exporting.",
  tips: [
    { zh: "要导出精灵图集，点「其他格式」。在「单次导出选项」里选帧范围，再查看「输出清单」。",
      en: "For a sprite atlas, choose Other formats. Set the frame range in One-off export options, then check Output files." },
  ],
} : step);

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

export { computeSplashDockTransform } from "./splashMath";
export type { SplashDockTransform } from "./splashMath";

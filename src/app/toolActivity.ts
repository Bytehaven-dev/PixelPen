import type { BrushSettings } from "../core/drawing/brushPresets";
import { t } from "../core/i18n";
import type { NormalBrushMode } from "../core/normal/brush";
import type { RightClickAction } from "../core/settings";
import { toolName } from "../shortcuts";
import type { ShortcutId, Tool } from "../shortcuts";
import { label } from "../ui";
import type { StatusAction } from "../components/StatusBar";

export function toolActivity(
  tool: Tool,
  shortcut: (id: ShortcutId) => string,
  rightClickAction: RightClickAction,
  shade: BrushSettings["shadeDirection"] | "replace",
  eraserWidth: number,
  normalBrush?: NormalBrushMode,
): StatusAction {
  const title = toolName(tool);
  const cancel = () => [shortcut("cancel"), t("common.cancel")].filter(Boolean).join(" ");
  const quick = rightClickAction === "eraser" ? label(`右键擦除 ${eraserWidth} px`, `Right erase ${eraserWidth} px`)
    : rightClickAction === "picker" ? label("右键取色", "Right pick color") : null;
  switch (tool) {
    case "brush":
    case "pencil": {
      const right = quick ?? (normalBrush === "direction" ? label("右键绘制当前法线方向", "Right-click paints the selected normal")
        : normalBrush ? label("右键使用当前法线画笔", "Right-click uses the current normal brush")
        : label("右键背景色", "Right background"));
      const hints = [label("Shift 直线", "Shift line"), label("Alt 取色", "Alt sample"), label("Alt + 右拖 调笔宽", "Alt + right-drag width")];
      return { title, hints: quick || normalBrush ? [right, ...hints] : hints,
        detail: [title, label("左键绘制", "Left draw"), right, ...hints].join(" · ") };
    }
    case "select": case "lasso": {
      const hints = [label("Shift 加选", "Shift add"), label("Alt 减选", "Alt subtract"), label("Shift + Alt 交集", "Shift + Alt intersect")];
      const transform = [shortcut("transform"), label("变换", "Transform")].filter(Boolean).join(" ");
      return { title, hints, detail: [title, ...hints, label("Ctrl 拖动复制", "Ctrl-drag copies"), transform].join(" · ") };
    }
    case "wand": return { title, hints: [label("横拖调容差", "Drag for tolerance"), label("Shift 加选 · Alt 减选", "Shift add · Alt subtract"), cancel()] };
    case "fill": {
      const hints = [label("按住预览", "Hold to preview"), label("横拖调容差 · 松开填色", "Drag for tolerance · Release to fill")];
      return { title, hints: quick ? [quick, ...hints, cancel()] : [...hints, label("右键背景色", "Right background"), cancel()] };
    }
    case "picker": return { title, hints: [label("拖动预览，松开取色", "Drag to preview"), label("左键前景 · 右键背景", "Left foreground · Right background"), cancel()] };
    case "shade": {
      if (shade === "replace") return { title: label("局部替色", "Replace color"),
        hints: [label("前景 → 背景", "FG → BG"), quick ?? label("右键反向替色", "Right-click to reverse"), label("保留透明度", "Keep alpha")] };
      const left = shade === "darken" ? label("左键压暗", "Left darken") : label("左键提亮", "Left lighten");
      const inverse = shade === "darken" ? label("右键提亮", "Right lighten") : label("右键压暗", "Right darken");
      return { title, hints: quick ? [quick, left] : [left, inverse] };
    }
    case "metadata": return { title, hints: [label("拖动标注", "Drag annotations"), label("引擎检查器可精确编辑", "Edit precisely in Engine inspector")] };
    case "move": return { title, hints: [label("拖动移动图层", "Drag to move"), label("Shift 锁轴 · 右键选层", "Shift locks axis · Right-click to pick"), label("方向键微调", "Arrows nudge")] };
    case "hand": return { title, hints: [label("拖动平移", "Drag to pan"), [shortcut("fit"), label("适应窗口", "Fit view")].filter(Boolean).join(" ")] };
    case "bezier": return { title, hints: [label("拖出曲线", "Drag a curve"), label("调整控制点后确认", "Adjust handles, then confirm"),
      ...(quick ? [label("起笔时", "On start") + " · " + quick] : [])] };
    case "text": return { title, hints: [label("单击画布放置文字", "Click to place text")] };
    default: return { title, hints: quick ? [quick] : undefined };
  }
}

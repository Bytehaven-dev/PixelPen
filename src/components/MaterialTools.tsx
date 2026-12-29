import {
  ArrowUpRight, Blend, ChevronDown, ChevronsDown, ChevronsUp, CircleOff, Contrast, Droplets, Image,
  Layers, Lock, Minus, MoveVertical, Palette, SlidersHorizontal, Sparkles, Sun, Waves,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { EditChannel, MaterialControls, MaterialDisplay } from "../core/materialControls";
import { material3DChannels } from "../core/material3d/types";
import type { NormalBrushMode } from "../core/normal/brush";
import { IconButton, label } from "../ui";
import type { MenuItem, OpenMenu } from "../ui";
import "./materialTools.css";

const spriteChannels = ["diffuse", "normal", "emission", "specular"] as const;
const surfaceChannels = material3DChannels.map(key => key === "base" ? "diffuse" : key);
const channels: Record<EditChannel, [string, string, LucideIcon]> = {
  diffuse: ["基础色", "Base", Palette], normal: ["法线", "Normal", ArrowUpRight],
  emission: ["自发光", "Emission", Sun], specular: ["高光", "Specular", Sparkles],
  height: ["高度", "Height", MoveVertical], roughness: ["粗糙度", "Roughness", Waves],
  metallic: ["金属度", "Metallic", Droplets], ao: ["遮蔽", "AO", Contrast],
};
const brushes: Record<NormalBrushMode, [string, string, LucideIcon]> = {
  direction: ["方向", "Direction", ArrowUpRight], flat: ["平面", "Flat", Minus],
  raise: ["凸起", "Raise", ChevronsUp], dent: ["凹陷", "Dent", ChevronsDown], smooth: ["平滑", "Smooth", Waves],
};
const displays: Record<MaterialDisplay, [string, string, LucideIcon]> = {
  base: ["原图", "Original", Image], channel: ["法线", "Normals", Layers],
  overlay: ["叠加", "Overlay", Blend], lit: ["光照", "Lighting", Sun],
};

export function MaterialTools({ material, showMenu }: { material: MaterialControls; showMenu: OpenMenu }) {
  const { channel, is3D, enabled, canLight, trial, brush, display } = material;
  const normal = channel === "normal";
  const space = is3D ? "3D" : "2D";
  const [zh, en, ChannelIcon] = channels[channel];
  const [brushZh, brushEn, BrushIcon] = brushes[brush];
  const [viewZh, viewEn, ViewIcon] = displays[display];
  const target = label("编辑目标", "Edit target");
  const brushTitle = label("法线画笔", "Normal brush");
  const viewTitle = label("画布显示", "Canvas display");
  const properties = label("材质属性", "Material properties");
  const state = trial || (is3D && !enabled) ? label("只读", "Read only")
    : !enabled ? label("未启用", "Off") : "";
  const targetName = space + " " + (is3D && normal ? label("手绘法线", "Painted normals") : label(zh, en));
  const brushName = label(brushZh, brushEn);
  const viewName = trial ? label("试照", "Preview") : label(viewZh, viewEn);
  const brushDisabled = trial || (!enabled && (is3D || !canLight));
  const brushHint = [brushTitle, brushName, !enabled && !brushDisabled && label("选用即启用法线", "Select to enable normals")]
    .filter(Boolean).join(" · ");
  const viewHint = [viewTitle, trial ? label("轮廓试照 · 只读", "Silhouette preview · Read only")
    : display === "lit" ? label("实时光照", "Live lighting") : viewName].join(" · ");
  const targetHint = [target, targetName, state, normal && brushName, normal && viewName].filter(Boolean).join(" · ");

  function brushItems(): MenuItem[] {
    // Re-selecting the current brush also enables normals and returns to the pencil.
    return (Object.keys(brushes) as NormalBrushMode[]).map(key => {
      const [zh, en, icon] = brushes[key];
      return { text: label(zh, en), icon, checked: key === brush, action: () => material.setBrush(key) };
    });
  }
  function displayItems(): MenuItem[] {
    return (Object.keys(displays) as MaterialDisplay[]).map(key => {
      const [zh, en, icon] = displays[key];
      return { text: label(zh, en), icon, checked: key === display && !trial, disabled: key === "lit" && !canLight,
        action: () => material.setDisplay(key) };
    });
  }
  function targetItems(): MenuItem[] {
    const items: MenuItem[] = (is3D ? surfaceChannels : spriteChannels).map(key => {
      const [zh, en, icon] = channels[key];
      return { text: label(zh, en), icon, checked: key === channel, detail: key === channel ? state : undefined,
        disabled: !is3D && key !== "diffuse" && !canLight, action: () => material.select(key) };
    });
    // Keep the full set reachable when a short or narrow dock folds the shortcuts.
    if (normal) items.push(null,
      { text: brushTitle, detail: brushName, icon: BrushIcon, disabled: brushDisabled, children: brushItems() },
      { text: viewTitle, detail: viewName, icon: ViewIcon, children: displayItems() });
    items.push(null, { text: properties, icon: SlidersHorizontal, action: material.open });
    return items;
  }

  return <div className="material-tools" role="group" aria-label={label("材质", "Material")}>
    <button type="button" className="material-target" aria-label={targetHint} data-tip={targetHint} aria-haspopup="menu"
      data-paused={!!state || undefined} onClick={event => showMenu(event.currentTarget, targetItems())}>
      <b>{space}</b><span>{label(zh, en)}</span><ChannelIcon className="material-glyph" size={14} aria-hidden />
      {state && <em>{trial || is3D ? <Lock size={12} aria-hidden /> : <CircleOff size={12} aria-hidden />}
        <span>{state}</span></em>}
      {normal && <BrushIcon className="material-summary" size={13} aria-hidden />}
      <ChevronDown className="material-caret" size={12} aria-hidden />
    </button>
    {normal && <>
      <button type="button" className="material-brush" aria-label={brushHint} data-tip={brushHint} aria-haspopup="menu"
        disabled={brushDisabled} onClick={event => showMenu(event.currentTarget, brushItems())}>
        <BrushIcon size={14} aria-hidden /><span>{brushName}</span><ChevronDown className="material-caret" size={12} aria-hidden />
      </button>
      <button type="button" className="material-display" aria-label={viewHint} data-tip={viewHint} aria-haspopup="menu"
        onClick={event => showMenu(event.currentTarget, displayItems())}>
        <ViewIcon size={14} aria-hidden /><span>{viewName}</span><ChevronDown className="material-caret" size={12} aria-hidden />
      </button>
    </>}
    <IconButton className="material-open" icon={SlidersHorizontal} title={properties} click={() => material.open()} />
  </div>;
}

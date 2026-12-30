import {
  AlignHorizontalJustifyCenter, AlignHorizontalJustifyEnd, AlignHorizontalJustifyStart,
  AlignVerticalJustifyCenter, AlignVerticalJustifyEnd, AlignVerticalJustifyStart, Blend, CircleDashed, Copy, Crosshair,
  Ellipsis, FlipHorizontal2, FlipVertical2, Focus, Link2, Link2Off, Magnet, Move, RotateCcw, RotateCw,
  SquareDashed, SquareMinus, SquarePlus,
} from "lucide-react";
import { MAX_SIDE } from "../core/types";
import type { Rect, SelectionMask } from "../core/types";
import type { Alignment, SelectionOptions, TransformAction } from "../core/selection/workflow";
import type { FloatingEdit } from "../Drawing";
import type { ShortcutId, Tool } from "../shortcuts";
import { IconButton, label } from "../ui";
import type { MenuItem, OpenMenu } from "../ui";
import { ScrubNumber, SegmentedControl, ToggleChip } from "./ui/Controls";
import "./selectionControls.css";

export type SelectionControlsProps = {
  selection: SelectionMask;
  agentSelection?: MenuItem;
  floating: FloatingEdit | null;
  transformTitle: string;
  canTransform: boolean;
  selectionOptions: SelectionOptions;
  changeSelection: (patch: Partial<SelectionOptions>) => void;
  transform: (action: TransformAction) => void;
};

type Props = SelectionControlsProps & {
  tool: Tool;
  vertical: boolean;
  shortcut: (id: ShortcutId) => string;
  showMenu: OpenMenu;
  rotation: "rotsprite" | "nearest";
  rotateWith: (method: "rotsprite" | "nearest") => void;
};

export function SelectionControls(props: Props) {
  const { tool, vertical, selection, floating, transform, shortcut, showMenu, selectionOptions: options, changeSelection } = props;
  const bounds = floating?.image.bounds ?? selection?.bounds;
  const disabled = !bounds?.w || (!floating && !props.canTransform);
  const scopeAction = !floating && props.agentSelection;
  const canAlignOutline = !floating && options.outline && !!selection?.bounds.w;
  const align = (value: Alignment) => () => transform({ align: value });
  const alignMenu = (): MenuItem[] => [
    { text: label("画布居中", "Center on canvas"), icon: Crosshair, action: align("center") }, null,
    { text: label("左对齐", "Align left"), icon: AlignHorizontalJustifyStart, action: align("left") },
    { text: label("水平居中", "Center horizontally"), icon: AlignHorizontalJustifyCenter, action: align("centerX") },
    { text: label("右对齐", "Align right"), icon: AlignHorizontalJustifyEnd, action: align("right") }, null,
    { text: label("顶对齐", "Align top"), icon: AlignVerticalJustifyStart, action: align("top") },
    { text: label("垂直居中", "Center vertically"), icon: AlignVerticalJustifyCenter, action: align("centerY") },
    { text: label("底对齐", "Align bottom"), icon: AlignVerticalJustifyEnd, action: align("bottom") },
  ];
  const more = (): MenuItem[] => disabled && scopeAction ? [scopeAction] : [
    ...(scopeAction ? [scopeAction, null] : []),
    ...(!floating ? [{ text: label("复制并变换", "Transform a copy"), icon: Copy, action: () => transform("copy") }, null] : []),
    { text: label("顺时针旋转 90°", "Rotate 90° clockwise"), icon: RotateCw, action: () => transform("cw") },
    { text: label("逆时针旋转 90°", "Rotate 90° counterclockwise"), icon: RotateCcw, action: () => transform("ccw") },
    { text: label("水平翻转", "Flip horizontally"), icon: FlipHorizontal2, action: () => transform("x") },
    { text: label("垂直翻转", "Flip vertically"), icon: FlipVertical2, action: () => transform("y") }, null,
    { text: "RotSprite", checked: props.rotation === "rotsprite", action: () => props.rotateWith("rotsprite") },
    { text: label("最近邻旋转", "Nearest rotation"), checked: props.rotation === "nearest", action: () => props.rotateWith("nearest") },
  ];
  function number(field: keyof Rect, name: string) {
    if (!bounds) return null;
    const position = field === "x" || field === "y";
    return <ScrubNumber compact label={field.toUpperCase()} ariaLabel={name} value={bounds[field]}
      min={position ? -MAX_SIDE * 2 : 1} max={position ? MAX_SIDE * 2 : Math.max(MAX_SIDE, bounds[field])}
      onChange={(value) => transform({ field, value })} />;
  }
  return <>
    {floating ? <>
      <div className="selection-numbers">
        {number("x", label("选区 X 坐标", "Selection X"))}
        {number("y", label("选区 Y 坐标", "Selection Y"))}
        {number("w", label("选区宽度", "Selection width"))}
        {number("h", label("选区高度", "Selection height"))}
      </div>
      <IconButton icon={floating.aspect ? Link2 : Link2Off} active={!!floating.aspect}
        title={label("锁定宽高比", "Lock aspect ratio")} click={() => transform("link")} />
    </> : <>
      {tool === "select" && <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("选框形状", "Marquee shape")}
        value={options.shape} onChange={(shape) => changeSelection({ shape })}
        options={[
          { value: "rect", icon: <SquareDashed size={13} />, label: label("矩形", "Rect") },
          { value: "ellipse", icon: <CircleDashed size={13} />, label: label("椭圆", "Oval") },
        ]} />}
      <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("选区组合", "Selection mode")}
        value={options.mode} onChange={(mode) => changeSelection({ mode, outline: false })}
        options={[
          { value: "replace", icon: <SquareDashed size={13} />, title: label("新建选区", "New selection") },
          { value: "add", icon: <SquarePlus size={13} />, title: label("加选", "Add to selection") },
          { value: "subtract", icon: <SquareMinus size={13} />, title: label("减选", "Subtract from selection") },
          { value: "intersect", icon: <Blend size={13} />, title: label("交集", "Intersect selection") },
        ]} />
      <ToggleChip label={label("只移选框", "Outline only")} icon={<Move size={12} />} checked={options.outline}
        onChange={(outline) => changeSelection({ outline, mode: "replace" })} />
      {bounds && <span className="mono selection-size">{bounds.w}×{bounds.h}</span>}
    </>}
    <div className="control-transform-group">
      {!floating && <IconButton icon={Focus} title={[props.transformTitle, shortcut("transform")].filter(Boolean).join(" · ")}
        click={() => transform("start")} disabled={!props.canTransform} />}
      <IconButton icon={Magnet} title={label("吸附画布边缘与中心", "Snap to canvas edges and center")} active={options.snap}
        click={() => changeSelection({ snap: !options.snap })} />
      <IconButton icon={Crosshair} title={label("对齐画布", "Align to canvas")} disabled={disabled && !canAlignOutline}
        click={(e) => showMenu(e.currentTarget, alignMenu())} />
      {(floating || tool !== "wand") && <>
        <IconButton icon={RotateCw} className="wide-transform" title={label("顺时针旋转 90°", "Rotate 90° clockwise")} disabled={disabled} click={() => transform("cw")} />
        <IconButton icon={FlipHorizontal2} className="wide-transform" title={label("水平翻转", "Flip horizontally")} disabled={disabled} click={() => transform("x")} />
      </>}
      <IconButton icon={Ellipsis} title={label("更多变换操作", "More transform actions")} disabled={disabled && (!scopeAction || scopeAction.disabled)}
        click={(e) => showMenu(e.currentTarget, more())} />
    </div>
  </>;
}

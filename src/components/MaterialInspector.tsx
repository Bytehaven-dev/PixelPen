import { Box, Copy, Scan } from "lucide-react";
import { material3DChannels, type Material3DChannel } from "../core/material3d/types";
import type { MaterialControls } from "../core/materialControls";
import type { PixelDocument } from "../core/types";
import { label } from "../ui";
import { NormalBallPicker } from "./NormalBallPicker";
import { ScrubNumber, SegmentedControl } from "./ui/Controls";
import "./material3d.css";

type Props = {
  doc: PixelDocument;
  controls: MaterialControls;
  normal: string;
  setNormal: (color: string) => void;
  scalar: number;
  setScalar: (n: number) => void;
  setStrength: (n: number) => void;
  previewStrength: (n: number | null) => void;
  setSource: (v: "height" | "paint") => void;
  hasSelection: boolean;
  copyHeight: (scope: "frame" | "selection") => void;
};

const channels: Record<Material3DChannel, [string, string]> = {
  base: ["底色", "Base"], height: ["高度", "Height"], normal: ["法线", "Normal"],
  roughness: ["粗糙度", "Roughness"], metallic: ["金属度", "Metallic"], ao: ["遮蔽", "AO"], emission: ["自发光", "Emission"],
};

export function MaterialInspector({ doc, controls, normal, setNormal, scalar, setScalar, setStrength, previewStrength, setSource, hasSelection, copyHeight }: Props) {
  if (!doc.material3d) return null;
  const { normalSource, strength } = doc.material3d;
  const channel = controls.channel === "diffuse" ? "base" : controls.channel;
  const scalarChannel = ["height", "roughness", "metallic", "ao"].includes(channel);
  const editLabel = label("编辑通道", "Edit channel");
  const sourceLabel = label("法线来源", "Normal source");

  return <section className="inspector-card mat3d-inspector">
    <header><h2><Box aria-hidden />{editLabel}</h2></header>
    <div className="mat3d-channel-strip" role="group" aria-label={editLabel}>
      {material3DChannels.map(key => <button key={key} type="button" aria-pressed={channel === key}
        onClick={() => controls.select(key === "base" ? "diffuse" : key)}>{label(...channels[key])}</button>)}
    </div>
    {scalarChannel && <ScrubNumber compact label={label("笔值", "Value")} value={scalar} min={0} max={255} onChange={setScalar} />}
    {channel === "normal" && <div className="mat3d-normal">
      <NormalBallPicker value={normal} onChange={setNormal} />
    </div>}
    <div className="mat3d-source">
      <div className="mat3d-source-heading">
        <h2>{sourceLabel}</h2>
        <span>{doc.frames.length > 1 ? label("模型与导出 · 全部帧", "Model & export · All frames") : label("模型与导出", "Model & export")}</span>
      </div>
      <SegmentedControl fullWidth ariaLabel={sourceLabel} value={normalSource} onChange={setSource} options={[
        { value: "height", label: label("高度生成", "From height") },
        { value: "paint", label: label("手绘", "Painted") },
      ]} />
      {channel === "normal" && normalSource === "height" &&
        <output>{label("输出仍用高度生成的法线", "Output uses height")}</output>}
      {channel === "height" && normalSource === "paint" &&
        <output>{label("输出仍用手绘法线", "Output uses painted normals")}</output>}
      {normalSource === "height" && <ScrubNumber compact label={label("起伏", "Relief")}
        value={strength} min={0} max={64} step={0.1} resetValue={2} commitOnRelease onScrubPreview={previewStrength} onChange={setStrength} />}
      <button type="button" className="pp-panel-btn" onClick={() => copyHeight("frame")}
        title={label("仅复制本帧的高度法线，所有帧改用手绘法线输出", "Copy this frame’s height normals only. All frames will use painted normals for output.")}>
        <Copy aria-hidden />{hasSelection ? label("整帧生成并精修", "Refine full frame") : label("从高度生成并精修", "Refine from height")}
      </button>
      <button type="button" className="pp-panel-btn" disabled={!hasSelection} onClick={() => copyHeight("selection")}
        title={label("从高度更新本帧选区内的手绘法线，保留法线来源", "Update painted normals from height inside this selection. Keep the normal source.")}>
        <Scan aria-hidden />{label("仅更新选区", "Update selection")}
      </button>
    </div>
  </section>;
}

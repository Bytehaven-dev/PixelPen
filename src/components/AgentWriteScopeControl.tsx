import { useMemo, useState } from "react";
import { agentFrameList, agentScopeInfo, captureAgentScope, writableAgentLayer } from "../core/agentWriteScope";
import type { AgentWriteScope } from "../core/agentWriteScope";
import type { DocTab } from "../core/workspace";
import { label } from "../ui";
import { ToggleSwitch, VisualSelect } from "./ui/Controls";

export function AgentWriteScopeControl({ target, active, range, scope, busy, onChange }: {
  target: DocTab;
  active: boolean;
  range: readonly string[];
  scope?: AgentWriteScope;
  busy: boolean;
  onChange: (id: string, next: AgentWriteScope | null) => void;
}) {
  const { doc } = target;
  const [chosen, choose] = useState(() => scope?.mask.layerId ?? doc.layers[target.activeLayer]?.id ?? "");
  const layerId = scope?.mask.layerId ?? chosen;
  const options = doc.layers.flatMap((layer, index) => layer.kind === "raster"
    ? [{ value: layer.id, label: layer.name, description: layer.id, disabled: !writableAgentLayer(doc, index) }] : []);
  const layerDisabled = !!scope || busy || !active || !options.length;
  const candidate = useMemo(() => active && !scope ? captureAgentScope(target, range, layerId) : null,
    [active, scope, target, range, layerId]);
  const info = agentScopeInfo(doc, scope ?? candidate ?? undefined);
  const frames = info ? agentFrameList(info.frames) : "";
  const hint = scope && !info?.valid
    ? label("目标已变化或被锁定，写入已阻止。请重新设置范围。", "Target changed or locked. Writes blocked. Set the scope again.")
    : !scope && !active
    ? label("切换到作画标签后选择帧和像素。", "Switch to the drawing tab to select frames and pixels.")
    : !info
    ? label("请先用选框或套索选取像素，再选择可写图层。", "Select pixels with a marquee or lasso, then choose an unlocked layer.")
    : label(`第 ${frames} 帧 · 每帧 ${info.pixelsPerFrame} 像素 · 左上角 (${info.bounds.x}, ${info.bounds.y})`,
      `Frames ${frames} · ${info.pixelsPerFrame} pixels per frame · Origin (${info.bounds.x}, ${info.bounds.y})`);
  return <>
    <div className="pp-agent-target-row">
      <span>{label("限定图层", "Edit layer")}</span>
      {/* A stream can take ownership while the portalled list is still open. */}
      <VisualSelect key={layerDisabled ? "locked" : "editable"} size="md" ariaLabel={label("Agent 可写图层", "Agent writable layer")}
        value={layerId} options={options} onChange={choose}
        placeholder={label("选择像素图层", "Choose raster layer")} disabled={layerDisabled} />
      <ToggleSwitch checked={!!scope} disabled={busy || (!scope && !candidate)}
        label={label("限定写入范围", "Limit writes")}
        onChange={checked => { if (!checked || candidate) onChange(target.id, checked ? candidate : null); }} />
    </div>
    <div className="pp-agent-target" role="status" title={hint} style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>{hint}</div>
    {(scope || busy || candidate) && <p className="pp-agent-interrupt">
      {busy ? label("作画结束后可调整范围。", "Finish drawing before changing the scope.")
        : scope ? label("仅允许选区内的像素笔画。关闭开关或标签后解除限制。", "Only raster strokes inside the selection are allowed. Turn off or close the tab to release.")
        : label("开启后固定所选帧、图层和选区。未多选时使用当前帧。", "Pin selected frames, layer and pixels. Select more frames in the timeline before enabling.")}
    </p>}
  </>;
}

import { useState } from "react";
import type { AttachmentZOrder, Frame, FrameId, FrameOrder } from "../core/types";
import { VisualSelect } from "./ui/Controls";
import "./frameOrder.css";

type Scope = "frame" | "selection" | "all";

export function FrameOrderControls({
  frames, frameIndex, selectedFrameIds, frameOrder, attachmentDefault, disabled, english, onChange,
}: {
  frames: readonly Frame[];
  frameIndex: number;
  selectedFrameIds?: readonly FrameId[];
  frameOrder?: FrameOrder;
  attachmentDefault?: AttachmentZOrder;
  disabled?: boolean;
  english: boolean;
  onChange(indices: number[], order: AttachmentZOrder | undefined): void;
}) {
  const [scope, setScope] = useState<Scope>("frame");
  const ids = new Set(selectedFrameIds);
  const selected = ids.size ? frames.flatMap(({ id }, i) => ids.has(id) ? [i] : []) : [];
  const target = (scope === "selection" && selected.length < 2) || frames.length < 2 ? "frame" : scope;
  const indices = target === "all" ? frames.map((_, i) => i) : target === "selection" ? selected : [frameIndex];
  const current = frameOrder?.[frameIndex];
  const mixed = indices.some(i => frameOrder?.[i] !== frameOrder?.[indices[0]]);
  const count = Object.keys(frameOrder ?? {}).length;
  const before = english ? "Behind" : "身后";
  const after = english ? "In front" : "身前";
  const fallback = english ? "Default" : "默认";
  const describe = (order?: AttachmentZOrder) => order === "front" ? after : order === "back" ? before : fallback;
  const name = attachmentDefault ? (english ? "Attachment order" : "附件遮挡") : (english ? "Slot order" : "槽位遮挡");
  const scopeLabel = english ? "Edit frames" : "编辑范围";
  return <div className="pp-frame-order" role="group" aria-label={name}>
    <div className="pp-frame-order-scope">
      <VisualSelect<Scope> size="xs" ariaLabel={name + " · " + scopeLabel} value={target}
        disabled={disabled || frames.length < 2} onChange={setScope}
        options={[
          { value: "frame", label: english ? `Frame ${frameIndex + 1}` : `第 ${frameIndex + 1} 帧` },
          { value: "selection", label: english ? `Selected (${selected.length})` : `所选帧 (${selected.length})`,
            disabled: selected.length < 2, description: english ? "Select frames in the timeline" : "在时间轴多选帧" },
          { value: "all", label: english ? `All ${frames.length} frames` : `全部 ${frames.length} 帧` },
        ]} />
      <span className="pp-frame-order-status">
        {disabled ? (english ? "Locked" : "已锁定") : mixed ? (english ? "Mixed" : "层序不同")
          : english ? `${count}/${frames.length} set` : `已设 ${count}/${frames.length}`}
      </span>
    </div>
    <div className="pp-frame-order-actions">
      {(["back", undefined, "front"] as const).map(order => {
        const tip = order === undefined
          ? (attachmentDefault
            ? (english ? "Use attachment default" : "沿用附件默认层位") + " · " + describe(attachmentDefault)
            : (english ? "Use the original layer order" : "沿用原图层顺序"))
          : order === "front" ? (english ? "In front of the character" : "置于角色与服装前方")
            : (english ? "Behind the character" : "置于角色与服装后方");
        return <button key={order ?? "default"} type="button" className="pp-panel-btn" data-tip={tip}
          aria-pressed={!mixed && frameOrder?.[indices[0]] === order}
          disabled={disabled} onClick={() => onChange(indices, order)}>{describe(order)}</button>;
      })}
    </div>
    {target !== "frame" && <span className="pp-frame-order-status">
      {english ? `Frame ${frameIndex + 1}` : `第 ${frameIndex + 1} 帧`} · {describe(current)}
    </span>}
  </div>;
}

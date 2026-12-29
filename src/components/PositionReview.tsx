import { useState } from "react";
import type { PositionPlan } from "../core/timeline/ops";
import { Dialog, label } from "../ui";
import "./positionReview.css";

/** Approval belongs to this exact range, displacement, document and set of layers. */
export function usePositionReview(plan: PositionPlan) {
  const [accepted, setAccepted] = useState<PositionPlan>();
  const { clippedPixels, clippedFrames, overwritten, overBudget } = plan;
  const risk = !!(clippedPixels || overwritten);
  const notice = overBudget ? <p role="alert" className="field-error">
    {label("超过工程像素上限，请缩小帧范围。", "Project pixel limit exceeded. Choose fewer frames.")}
  </p> : risk ? <div className="position-review">
    <div role="status">
      {overwritten > 0 && <p>{label(`将覆盖 ${overwritten} 帧已有画稿`,
        `Overwrites artwork in ${overwritten} frame${overwritten === 1 ? "" : "s"}`)}</p>}
      {clippedPixels > 0 && <p title={[...clippedFrames].map(i => "#" + (i + 1)).join(", ")}>{label(`${clippedFrames.size} 帧将裁掉 ${clippedPixels} 个像素`,
        `Clips ${clippedPixels} px across ${clippedFrames.size} frame${clippedFrames.size === 1 ? "" : "s"}`)}</p>}
    </div>
    <label className="check-field">
      <input type="checkbox" checked={accepted === plan}
        onChange={e => setAccepted(e.currentTarget.checked ? plan : undefined)} />
      {clippedPixels && overwritten ? label("允许覆盖并裁切", "Allow overwrite and clipping")
        : clippedPixels ? label("允许裁切", "Allow clipping") : label("允许覆盖", "Allow overwrite")}
    </label>
  </div> : null;
  return { notice, ready: !overBudget && (!risk || accepted === plan) };
}

export function MotionMoveReview({ frame, visible, all, apply, cancel }: {
  frame: number; visible: PositionPlan; all?: PositionPlan;
  apply(plan: PositionPlan): void; cancel(): void;
}) {
  const [includeHidden, setIncludeHidden] = useState(false);
  const plan = includeHidden && all ? all : visible;
  const { notice, ready } = usePositionReview(plan);
  return <Dialog title={label("移动轨迹节点", "Move motion node")} close={cancel}>
    <div className="dialog-form">
      <p role="status">{label(`第 ${frame + 1} 帧将移动 ${plan.moves.length} 个图层`,
        `Frame ${frame + 1} · Move ${plan.moves.length} layer${plan.moves.length === 1 ? "" : "s"}`)}</p>
      {all && <label className="check-field" title={visible.hidden.join(", ")}>
        <input type="checkbox" checked={includeHidden} onChange={e => setIncludeHidden(e.currentTarget.checked)} />
        {label(`同时移动 ${visible.hidden.length} 个隐藏图层（含未激活槽位）`,
          `Also move ${visible.hidden.length} hidden layer${visible.hidden.length === 1 ? "" : "s"} (including inactive slot items)`)}
      </label>}
      {notice}
      <div className="dialog-footer">
        <button type="button" className="secondary" onClick={cancel}>{label("取消", "Cancel")}</button>
        <button type="button" className="primary" disabled={!ready || !plan.moves.length}
          onClick={() => apply(plan)}>{label("移动", "Move")}</button>
      </div>
    </div>
  </Dialog>;
}

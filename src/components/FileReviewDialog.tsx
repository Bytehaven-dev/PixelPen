import { FileWarning } from "lucide-react";
import type { FileChoice, FileReview } from "../core/fileReview";
import { Dialog, label } from "../ui";
import { confirmationEvents, useConfirmationGuard } from "./confirmation";

export type FilePrompt = { review: FileReview; answer: (choice: FileChoice) => void };

export function FileReviewDialog({ review, answer }: FilePrompt) {
  const guard = useConfirmationGuard(true);
  const cancel = () => answer("cancel");
  const upgrade = review.kind === "upgrade";
  const path = <small className="confirm-path" dir="ltr" title={review.path}>{review.path}</small>;
  return <Dialog className="confirm-recovery" icon={FileWarning} close={cancel}
    title={upgrade ? label("保存为 PXP v2？", "Save as PXP v2?") : label("裁切画布外的像素？", "Crop pixels outside the canvas?")}>
    <div className="confirm-message" role="alert">
      {upgrade ? <>
        <p>{label("以下设置需要 PXP v2，PixelPen 1.7.0 无法打开。", "These settings need PXP v2, which PixelPen 1.7.0 cannot open.")}</p>
        <strong>{review.reasons.join(label("、", ", "))}</strong>
        <p>{label("另存副本可保留下方的 v1 原件。", "Save a copy to keep the original v1 file below.")}</p>
        {path}
      </> : <>
        <p>{label("导入后将失去以下帧中画布外的非透明像素。原文件保持不变。",
          "Importing will discard nontransparent pixels outside the canvas in these frames. The source file stays intact.")}</p>
        {path}
        {review.layers.map(({ layer, name, frames }) => <div key={layer}>
          <strong>{label("图层", "Layer")} {layer} · <bdi>{name}</bdi></strong> — {label("帧", "Frames")} {frames}
        </div>)}
      </>}
    </div>
    <div className="dialog-footer" {...confirmationEvents} onPointerDownCapture={guard.onPointerDownCapture}>
      <button type="button" className="secondary" data-initial-focus={upgrade ? undefined : true}
        onClick={cancel} onKeyDown={guard.onCancelKeyDown}>{label("取消", "Cancel")}</button>
      {upgrade ? <>
        <button type="button" className="danger" disabled={guard.guarded}
          onClick={() => answer("overwrite")}>{label("覆盖并升级", "Overwrite and upgrade")}</button>
        <button type="button" className="primary" data-initial-focus
          onKeyDown={guard.onCancelKeyDown} onClick={() => answer("copy")}>{label("另存副本…", "Save a copy…")}</button>
      </> : <button type="button" className="primary" disabled={guard.guarded}
        onClick={() => answer("clip")}>{label("裁切并导入", "Crop and import")}</button>}
    </div>
  </Dialog>;
}

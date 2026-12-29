import { useLayoutEffect, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import type { IsolatedPreview } from "../core/fx/cleanup";
import { Dialog, label } from "../ui";
import { SegmentedControl } from "./ui/Controls";
import "./artCheck.css";

type Props = {
  preview: IsolatedPreview;
  scope: string;
  close: () => void;
  apply: () => void;
};

export default function IsolatedPixelsDialog({ preview, scope, close, apply }: Props) {
  const { pixels, width, height, hits, count, links } = preview;
  const unit = count === 1 ? "pixel" : "pixels";
  const canvas = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<"mark" | "after">("mark");
  useLayoutEffect(() => {
    const stage = canvas.current!.parentElement!;
    // A fit-to-window downsample would hide some single pixels on large canvases.
    stage.scrollLeft = hits.bounds.x + hits.mask.indexOf(1) - stage.clientWidth / 2;
    stage.scrollTop = hits.bounds.y - stage.clientHeight / 2;
  }, [hits]);
  useLayoutEffect(() => {
    const image = pixels.slice();
    const { x, y, w } = hits.bounds;
    const marker = mode === "mark" ? [255, 55, 120, 255] : [0, 0, 0, 0];
    hits.mask.forEach((hit, i) => {
      if (hit) image.set(marker, ((y + Math.floor(i / w)) * width + x + i % w) * 4);
    });
    canvas.current!.getContext("2d")!.putImageData(new ImageData(image, width, height), 0, 0);
  }, [mode, pixels, hits, width, height]);

  return <Dialog title={label("移除八邻孤点", "Remove 8-way isolated pixels")} icon={Sparkles} close={close} className="ac-cleanup">
    <div className="dialog-form">
      <p>{scope}</p>
      <div>
        <SegmentedControl<"mark" | "after"> value={mode} ariaLabel={label("孤点预览", "Cleanup preview")} fullWidth
          options={[{ value: "mark", label: label("高亮孤点", "Highlight isolated pixels") },
            { value: "after", label: label("移除后", "After removal") }]} onChange={setMode} />
        <div className="ac-stage dark">
          <canvas ref={canvas} width={width} height={height} style={{ minWidth: width, minHeight: height }} />
        </div>
        <p>{label("只移除周围八格（含选区外）都为空的像素。", "All eight neighbors must be empty, including those outside the selection.")}</p>
      </div>
      {links > 1 && <span role="status">{label(`将同步更改 ${links} 个关联单元格。`, `All ${links} linked cels will change.`)}</span>}
      <div className="dialog-footer">
        <button type="button" className="secondary" onClick={close}>{label("取消", "Cancel")}</button>
        <button type="button" className="primary" onClick={apply}>{label(`移除 ${count} 个像素`, `Remove ${count} ${unit}`)}</button>
      </div>
    </div>
  </Dialog>;
}

import { FrameThumbnail } from "../Artwork";
import type { PixelDocument } from "../core/types";
import { label } from "../ui";

export function ComparisonFrame({ doc, index, maxSide }: { doc: PixelDocument; index: number; maxSide: number }) {
  return index < doc.frames.length
    ? <FrameThumbnail doc={doc} index={index} maxSide={maxSide} />
    : <small>{label("没有对应帧", "No matching frame")}</small>;
}

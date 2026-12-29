import type { TemplateKind } from "../../ui";
import { label, templateInfo } from "../../ui";
import { TemplateGlyph } from "./PixelGlyphs";

export type TemplateCardProps = {
  kind: TemplateKind;
  quick?: boolean;
  pressed?: boolean;
  onSelect: () => void;
};

export function TemplateCard({ kind, quick, pressed, onSelect }: TemplateCardProps) {
  const { title, size, detail } = templateInfo(kind);
  const quickTitle = kind === "autotile" ? label("自动瓦片", "Autotile")
    : kind === "dungeon" ? label("瓦片地图", "Tilemap") : title;
  const quickDetail = kind === "autotile" ? label("47 格绘制模板", "47-tile template")
    : kind === "sprite" ? size + " · " + detail : size;
  return <button type="button" className="pp-template-card" onClick={onSelect} aria-pressed={pressed}
    aria-label={quick ? [label("直接创建", "Create now"), quickTitle, kind === "autotile" && quickDetail,
      size + " px", detail].filter(Boolean).join(" · ") : undefined}>
    <span className="pp-template-icon"><TemplateGlyph kind={kind} /></span>
    <span className="pp-template-copy">
      <strong>{quick ? quickTitle : title}</strong>
      <small>{quick ? quickDetail : size + " px\n" + detail}</small>
    </span>
  </button>;
}

export default TemplateCard;

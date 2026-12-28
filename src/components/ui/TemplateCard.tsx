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
  const description = [size + " px", detail].join(quick ? " · " : "\n");
  return <button type="button" className="pp-template-card" onClick={onSelect} aria-pressed={pressed}
    aria-label={quick ? label("直接创建", "Create now") + " · " + title + " · " + description : undefined}>
    <span className="pp-template-icon"><TemplateGlyph kind={kind} /></span>
    <span className="pp-template-copy">
      <strong>{title}</strong>
      <small>{description}</small>
    </span>
  </button>;
}

export default TemplateCard;

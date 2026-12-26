import type { TemplateKind } from "../../ui";
import { label, templateDescriptions } from "../../ui";
import { TemplateGlyph } from "./PixelGlyphs";

export type TemplateCardProps = {
  kind: TemplateKind;
  title: string;
  onSelect: () => void;
};

export function TemplateCard({ kind, title, onSelect }: TemplateCardProps) {
  const name = title.replace(/^\d+×\d+\s*·?\s*/, "");
  return <button type="button" className="pp-template-card" onClick={onSelect}>
    <span className="pp-template-icon"><TemplateGlyph kind={kind} /></span>
    <span className="pp-template-copy">
      <strong>{name}</strong>
      <small>{label(...templateDescriptions[kind])}</small>
    </span>
  </button>;
}

export default TemplateCard;

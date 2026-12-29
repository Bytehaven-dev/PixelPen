import { DEFAULT_BRUSH_LIMIT, MAX_BRUSH_LIMIT, sanitizeBrushLimit } from "../core/agentBrushPolicy";
import { label } from "../ui";
import { VisualSelect } from "./ui/Controls";

export function AgentBrushLimit({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const options = Array.from({ length: MAX_BRUSH_LIMIT }, (_, i) => {
    const count = i + 1;
    if (count === 1) return { value: "1", label: label("1 支（单笔）", "1 brush") };
    const text = label(`${count} 支`, `${count} brushes`);
    return { value: String(count), label: count === DEFAULT_BRUSH_LIMIT ? text + label("（默认）", " (default)") : text };
  });
  return <div className="pp-agent-target-row">
    <span>{label("新任务画笔上限", "Brush limit for new tasks")}</span>
    <VisualSelect size="md" className="pp-agent-brush-limit" ariaLabel={label("新任务的画笔上限", "Brush limit for new tasks")}
      options={options} value={String(sanitizeBrushLimit(value))} onChange={next => onChange(sanitizeBrushLimit(next))} />
  </div>;
}

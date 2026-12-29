import { ChevronDown, ChevronUp, CopyPlus, Trash2 } from "lucide-react";
import type { MacroStep } from "../core/bridge";
import { MAX_MACRO_STEPS } from "../core/macros";
import type { MacroDraft, MacroDraftStep } from "../core/macros";
import { ScrubNumber, ToggleSwitch, VisualSelect } from "./ui/Controls";

type Translate = (zh: string, en: string) => string;

function Parameters({ step, update, t }: { step: MacroStep; update: (step: MacroStep) => void; t: Translate }) {
  switch (step.kind) {
    case "outline": {
      const hex = step.color.replace(/^#/, "");
      return <div className="macro-outline">
        <VisualSelect size="xs" ariaLabel={t("描边模式", "Outline mode")} value={step.mode}
          options={[
            { value: "selOut", label: t("自适应", "Adaptive") },
            { value: "solid", label: t("纯色", "Solid") },
          ]}
          onChange={(mode) => update({ ...step, mode })} />
        {step.mode === "solid" && <label className="macro-color">
          <input type="color" aria-label={t("描边颜色", "Outline color")} value={"#" + hex.slice(0, 6)}
            onChange={(event) => update({ ...step, color: event.target.value + hex.slice(6) })} />
          {"#" + hex.toUpperCase()}
        </label>}
        <VisualSelect size="xs" ariaLabel={t("描边厚度", "Thickness")} value={String(step.thickness)}
          options={[
            { value: "1", label: "1 px" },
            { value: "2", label: "2 px" },
          ]}
          onChange={(val) => update({ ...step, thickness: val === "1" ? 1 : 2 })} />
        <VisualSelect size="xs" ariaLabel={t("描边位置", "Position")} value={step.inner ? "in" : "out"}
          options={[
            { value: "out", label: t("外侧", "Outer") },
            { value: "in", label: t("内侧", "Inner") },
          ]}
          onChange={(val) => update({ ...step, inner: val === "in" })} />
        <VisualSelect size="xs" ariaLabel={t("邻域", "Connectivity")} value={String(step.connectivity)}
          options={[
            { value: "4", label: t("4 邻域", "4-way") },
            { value: "8", label: t("8 邻域", "8-way") },
          ]}
          onChange={(val) => update({ ...step, connectivity: val === "4" ? 4 : 8 })} />
      </div>;
    }
    case "cleanup": return <ScrubNumber compact label={t("像素数 ≤", "Pixels ≤")} min={0} max={0xffffffff}
      value={step.maxIslandSize} onChange={(maxIslandSize) => update({ ...step, maxIslandSize })} />;
    case "autoTrim": return <ScrubNumber compact label={t("保留边距", "Margin")} min={0} max={0xffffffff}
      value={step.margin} unit="px" onChange={(margin) => update({ ...step, margin })} />;
    case "generateNormals": return <ScrubNumber compact label={t("斜面宽度", "Bevel")} min={1} max={16}
      value={step.bevel} unit="px" onChange={(bevel) => update({ ...step, bevel })} />;
    case "syncAllProfiles": return <small>{t("写入文件", "Writes files")}</small>;
  }
}

export function macroStepNames(t: Translate): Record<MacroStep["kind"], string> {
  return {
    outline: t("自动描边", "Outline"), cleanup: t("清理杂点", "Remove specks"),
    autoTrim: t("自动裁边", "Auto-trim"), generateNormals: t("全帧生成法线", "Generate normals"),
    syncAllProfiles: t("同步全部导出预设", "Sync all profiles"),
  };
}

export function MacroSteps({ draft, change, t }: {
  draft: MacroDraft; change: (draft: MacroDraft) => void; t: Translate;
}) {
  const names = macroStepNames(t);
  const enabledCount = draft.steps.filter((row) => row.enabled).length;
  function patch(index: number, update: Partial<MacroDraftStep>) {
    const steps = [...draft.steps];
    steps[index] = { ...steps[index], ...update };
    change({ ...draft, steps });
  }
  function move(index: number, delta: number) {
    const steps = [...draft.steps];
    const [item] = steps.splice(index, 1);
    steps.splice(index + delta, 0, item);
    change({ ...draft, steps });
  }
  function duplicate(index: number) {
    const steps = [...draft.steps];
    const id = Math.max(...steps.map((row) => row.id)) + 1;
    steps.splice(index + 1, 0, { ...steps[index], id });
    change({ ...draft, steps });
  }
  return <ol className="pp-macro-steps" aria-label={t("执行步骤顺序", "Execution order")}>
    {draft.steps.map(({ id, definition: step, enabled }, index) => {
      const label = names[step.kind];
      const repeated = draft.steps.some((row) => row.id !== id && row.definition.kind === step.kind);
      const params = enabled && <Parameters t={t} step={step} update={(definition) => patch(index, { definition })} />;
      return <li key={id} className="pp-macro-step" data-enabled={enabled}>
        <div className="macro-step-row" title={step.kind === "cleanup"
          ? t("斜角相邻的像素也算相连", "Diagonally adjacent pixels count as connected") : undefined}>
          <ToggleSwitch checked={enabled} label={label} disabled={!enabled && enabledCount >= MAX_MACRO_STEPS}
            onChange={(enabled) => patch(index, { enabled })} />
          {step.kind !== "outline" && params}
          <div className="macro-step-tools">
            {repeated && <button className="pp-icon" aria-label={t("删除步骤", "Remove step") + " · " + label}
              title={t("删除步骤", "Remove step")}
              onClick={() => change({ ...draft, steps: draft.steps.filter((row) => row.id !== id) })}><Trash2 /></button>}
            {enabled && step.kind !== "syncAllProfiles" && <button className="pp-icon" disabled={draft.steps.length >= MAX_MACRO_STEPS}
              aria-label={t("复制步骤", "Duplicate step") + " · " + label} title={t("复制步骤", "Duplicate step")}
              onClick={() => duplicate(index)}><CopyPlus /></button>}
            <button className="pp-icon" disabled={!index} title={t("上移步骤", "Move up")} aria-label={t("上移步骤", "Move up") + " · " + label}
              onClick={() => move(index, -1)}><ChevronUp /></button>
            <button className="pp-icon" disabled={index === draft.steps.length - 1} title={t("下移步骤", "Move down")} aria-label={t("下移步骤", "Move down") + " · " + label}
              onClick={() => move(index, 1)}><ChevronDown /></button>
          </div>
        </div>
        {step.kind === "outline" && params}
      </li>;
    })}
  </ol>;
}

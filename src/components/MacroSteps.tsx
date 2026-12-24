import { ChevronDown, ChevronUp, CopyPlus, Trash2 } from "lucide-react";
import type { MacroStep } from "../core/bridge";
import { MAX_MACRO_STEPS } from "../core/macros";
import type { MacroDraft, MacroDraftStep } from "../core/macros";
import { ScrubNumber, ToggleSwitch } from "./ui/Controls";

type Translate = (zh: string, en: string) => string;

function Parameters({ step, update, t }: { step: MacroStep; update: (step: MacroStep) => void; t: Translate }) {
  switch (step.kind) {
    case "outline": {
      const hex = step.color.replace(/^#/, "");
      return <div className="macro-outline">
        <select aria-label={t("描边模式", "Outline mode")} value={step.mode}
          onChange={(event) => update({ ...step, mode: event.target.value === "solid" ? "solid" : "selOut" })}>
          <option value="selOut">{t("自适应", "Sel-out")}</option><option value="solid">{t("纯色", "Solid")}</option>
        </select>
        {step.mode === "solid" && <label className="macro-color">
          <input type="color" aria-label={t("描边颜色", "Outline color")} value={"#" + hex.slice(0, 6)}
            onChange={(event) => update({ ...step, color: event.target.value + hex.slice(6) })} />
          {"#" + hex.toUpperCase()}
        </label>}
        <select aria-label={t("描边厚度", "Thickness")} value={step.thickness}
          onChange={(event) => update({ ...step, thickness: event.target.value === "1" ? 1 : 2 })}>
          <option value={1}>1 px</option><option value={2}>2 px</option>
        </select>
        <select aria-label={t("描边位置", "Position")} value={step.inner ? "in" : "out"}
          onChange={(event) => update({ ...step, inner: event.target.value === "in" })}>
          <option value="out">{t("外侧", "Outer")}</option><option value="in">{t("内侧", "Inner")}</option>
        </select>
        <select aria-label={t("邻域", "Connectivity")} value={step.connectivity}
          onChange={(event) => update({ ...step, connectivity: event.target.value === "4" ? 4 : 8 })}>
          <option value={4}>{t("4 邻域", "4-way")}</option><option value={8}>{t("8 邻域", "8-way")}</option>
        </select>
      </div>;
    }
    case "cleanup": return <ScrubNumber compact label={t("像素数 ≤", "Pixels ≤")} min={0} max={0xffffffff}
      value={step.maxIslandSize} onChange={(maxIslandSize) => update({ ...step, maxIslandSize })} />;
    case "autoTrim": return <ScrubNumber compact label={t("保留边距", "Margin")} min={0} max={0xffffffff}
      value={step.margin} unit="px" onChange={(margin) => update({ ...step, margin })} />;
    case "generateNormals": return <ScrubNumber compact label={t("斜面宽度", "Bevel")} min={1} max={16}
      value={step.bevel} unit="px" onChange={(bevel) => update({ ...step, bevel })} />;
    case "syncAllProfiles": return <small>{t("将写入导出目录", "Writes to disk")}</small>;
  }
}

export function MacroSteps({ draft, change, t }: {
  draft: MacroDraft; change: (draft: MacroDraft) => void; t: Translate;
}) {
  const names: Record<MacroStep["kind"], string> = {
    outline: t("自动描边", "Outline"), cleanup: t("清理孤立噪点", "Clean isolated pixels"),
    autoTrim: t("自动裁边", "Auto-trim"), generateNormals: t("全帧生成法线", "Generate normals"),
    syncAllProfiles: t("同步全部导出预设", "Sync export profiles"),
  };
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
        <div className="macro-step-row">
          <ToggleSwitch checked={enabled} label={label} disabled={!enabled && enabledCount >= MAX_MACRO_STEPS}
            onChange={(enabled) => patch(index, { enabled })} />
          {step.kind !== "outline" && params}
          <div className="macro-step-tools">
            {repeated && <button className="pp-icon" aria-label={t("删除步骤", "Remove step") + " · " + label}
              onClick={() => change({ ...draft, steps: draft.steps.filter((row) => row.id !== id) })}><Trash2 /></button>}
            {enabled && step.kind !== "syncAllProfiles" && <button className="pp-icon" disabled={draft.steps.length >= MAX_MACRO_STEPS}
              aria-label={t("复制步骤", "Duplicate step") + " · " + label} title={t("复制步骤", "Duplicate step")}
              onClick={() => duplicate(index)}><CopyPlus /></button>}
            <button className="pp-icon" disabled={!index} aria-label={t("上移步骤", "Move up") + " · " + label}
              onClick={() => move(index, -1)}><ChevronUp /></button>
            <button className="pp-icon" disabled={index === draft.steps.length - 1} aria-label={t("下移步骤", "Move down") + " · " + label}
              onClick={() => move(index, 1)}><ChevronDown /></button>
          </div>
        </div>
        {step.kind === "outline" && params}
      </li>;
    })}
  </ol>;
}

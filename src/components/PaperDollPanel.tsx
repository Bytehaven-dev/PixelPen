import { useId, useRef, useState } from "react";
import { Download, Layers, Palette, Shuffle, Sparkles } from "lucide-react";
import { CollapseChevron, CollapsibleSection, VisualSelect } from "./ui/Controls";
import type { VisualSelectOption } from "./ui/Controls";
import { tryApplyOutfitPreset, tryCaptureOutfitPreset, tryRandomizeOutfit, trySelectSlotItem } from "../core/layers/slots";
import { groupLayersByParent, topVisibleLayer } from "../core/layers/tree";
import { isOrderSlot, setSlotFrameOrder } from "../core/layers/frameOrder";
import { FrameOrderControls } from "./FrameOrderControls";
import type { Locale } from "../core/settings";
import type { PixelDocument } from "../core/types";
import "./panels.css";

export type PaperDollChange = {
  doc: PixelDocument;
  variantId: string | null;
  action: "selectSlotItem" | "selectVariant" | "saveOutfit" | "applyOutfit" | "randomizeOutfit" | "slotFrameOrder";
};

export type PaperDollPanelProps = {
  doc: PixelDocument;
  frameIndex?: number;
  selectedFrameIds?: readonly string[];
  onBeginFrameEdit?(): void;
  variantId: string | null;
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  onChange: (change: PaperDollChange) => void;
  onExport: (layerSplit: "bySlotItem") => void;
  locale?: Locale;
};

export function PaperDollPanel({
  doc, frameIndex = doc.activeFrame, selectedFrameIds, onBeginFrameEdit,
  variantId, collapsed, onCollapsedChange, onChange, onExport, locale = "zh-CN",
}: PaperDollPanelProps) {
  const english = locale === "en-US";
  const id = useId();
  const heading = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [presetId, setPresetId] = useState("");
  const [orderId, setOrderId] = useState("");
  const title = english ? "Paper doll" : "纸娃娃换装";
  const presets = doc.outfitPresets ?? [];
  const currentPreset = presets.some((preset) => preset.id === presetId) ? presetId : "";
  const slots = doc.layers.filter((layer) => layer.kind === "group" && layer.groupMode === "slot").reverse();
  const orderSlots = slots.filter(isOrderSlot);
  const orderSlot = orderSlots.find(slot => slot.id === orderId) ?? orderSlots[0];
  const children = groupLayersByParent(doc.layers);
  const hasItems = slots.some((slot) => children.get(slot.id)?.length);

  function savePreset() {
    if (!name.trim() || !slots.length) return;
    const result = tryCaptureOutfitPreset(doc, name, variantId);
    if (!result.ok) return setError(result.error.message);
    setError("");
    const updated = result.value;
    setPresetId(updated.outfitPresets?.at(-1)?.id ?? "");
    setName("");
    onChange({ doc: updated, variantId, action: "saveOutfit" });
  }

  function applyPreset() {
    if (!currentPreset) return;
    const result = tryApplyOutfitPreset(doc, currentPreset);
    if (!result.ok) return setError(result.error.message);
    setError("");
    onChange({ ...result.value, action: "applyOutfit" });
  }

  return <section className={"inspector-card pp-paper-doll" + (collapsed ? " is-collapsed" : "")} aria-label={title} onKeyDown={(event) => {
    if (event.key !== "Escape" || collapsed) return;
    event.preventDefault();
    event.stopPropagation();
    heading.current?.focus();
    onCollapsedChange(true);
  }}>
    <header>
      <button ref={heading} type="button" className="section-toggle" aria-expanded={!collapsed} aria-controls={id}
        onClick={() => onCollapsedChange(!collapsed)}>
        <CollapseChevron open={!collapsed} size={14} />{title}
      </button>
    </header>
    <CollapsibleSection id={id} open={!collapsed}>
      <div className="pp-paper-body">
      {error && <p className="field-error" role="alert">{error}</p>}
      {!slots.length && <p className="pp-muted">{english ? "No equipment slots in this project" : "当前工程没有装备槽"}</p>}
      {slots.length > 0 && <div className="pp-slot-list" role="group" aria-label={english ? "Equipment slots" : "装备槽"}>
        {slots.map((slot) => {
          const items = children.get(slot.id) ?? [];
          const active = topVisibleLayer(items)?.id ?? "";
          return <label key={slot.id} className="pp-field pp-slot">
            <span className="pp-ellipsis" data-tip={slot.name}>{slot.name}</span>
            <VisualSelect
              size="sm"
              ariaLabel={slot.name}
              value={active}
              disabled={items.length === 0}
              options={[
                { value: "", label: english ? "Empty" : "空槽" },
                ...[...items].reverse().map((item): VisualSelectOption<string> => ({ value: item.id, label: item.name, icon: <Layers size={13} /> })),
              ]}
              onChange={(val) => {
                const result = trySelectSlotItem(doc, slot.id, val || null);
                if (!result.ok) return setError(result.error.message);
                setError("");
                const updated = result.value;
                if (updated !== doc) onChange({ doc: updated, variantId, action: "selectSlotItem" });
              }}
            />
          </label>;
        })}
      </div>}
      {orderSlot && <fieldset className="pp-fieldset pp-slot-order"
        onPointerDownCapture={onBeginFrameEdit} onFocusCapture={onBeginFrameEdit}>
        <legend>{english ? "Draw order by frame" : "逐帧遮挡"}</legend>
        <VisualSelect size="sm" ariaLabel={english ? "Slot to reorder" : "遮挡槽位"}
          value={orderSlot.id} options={orderSlots.map(slot => ({ value: slot.id, label: slot.name }))}
          onChange={setOrderId} disabled={orderSlots.length === 1} />
        <FrameOrderControls key={orderSlot.id} frames={doc.frames} frameIndex={frameIndex}
          selectedFrameIds={selectedFrameIds} frameOrder={orderSlot.frameOrder}
          disabled={orderSlot.locked} english={english} onChange={(indices, order) => {
            const updated = setSlotFrameOrder(doc, orderSlot.id, indices, order);
            if (updated !== doc) onChange({ doc: updated, variantId, action: "slotFrameOrder" });
          }} />
      </fieldset>}
      {doc.paletteVariants.length > 0 && <label className="pp-field">
        {english ? "Palette variant" : "换色方案"}
        <VisualSelect
          size="sm"
          ariaLabel={english ? "Palette variant" : "换色方案"}
          value={doc.paletteVariants.some((variant) => variant.id === variantId) ? variantId! : ""}
          options={[
            { value: "", label: english ? "Original palette" : "原始色板", icon: <Palette size={13} /> },
            ...doc.paletteVariants.map((variant): VisualSelectOption<string> => ({ value: variant.id, label: variant.name, icon: <Palette size={13} /> })),
          ]}
          onChange={(val) => onChange({ doc, variantId: val || null, action: "selectVariant" })}
        />
      </label>}
      <fieldset className="pp-fieldset pp-outfits">
        <legend>{english ? "Outfit presets" : "套装预设"}</legend>
        <div className="pp-outfit-row">
          <VisualSelect
            size="sm"
            ariaLabel={english ? "Outfit preset" : "选择套装预设"}
            value={currentPreset}
            options={[
              { value: "", label: english ? "Choose outfit" : "选择套装", icon: <Sparkles size={13} /> },
              ...presets.map((preset): VisualSelectOption<string> => ({ value: preset.id, label: preset.name, icon: <Sparkles size={13} /> })),
            ]}
            onChange={setPresetId}
          />
          <button type="button" className="pp-button" disabled={!currentPreset} onClick={applyPreset}>
            {english ? "Apply" : "应用"}
          </button>
        </div>
        <div className="pp-outfit-row">
          <input type="text" value={name} placeholder={english ? "Outfit name" : "套装名称"}
            aria-label={english ? "Outfit name" : "套装名称"} disabled={!slots.length}
            onChange={(event) => setName(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); savePreset(); } }} />
          <button type="button" className="pp-button" disabled={!name.trim() || !slots.length} onClick={savePreset}>
            {english ? "Save" : "保存"}
          </button>
        </div>
      </fieldset>
      <div className="pp-paper-actions">
        <button type="button" className="pp-button" disabled={!hasItems} onClick={() => {
          const result = tryRandomizeOutfit(doc);
          if (!result.ok) return setError(result.error.message);
          setError("");
          const updated = result.value;
          if (updated !== doc) onChange({ doc: updated, variantId, action: "randomizeOutfit" });
        }}>
          <Shuffle aria-hidden="true" />{english ? "Randomize" : "随机组合"}
        </button>
        <button type="button" className="pp-button" disabled={!hasItems} onClick={() => onExport("bySlotItem")}>
          <Download aria-hidden="true" />{english ? "Export outfits" : "纸娃娃导出"}
        </button>
      </div>
      </div>
    </CollapsibleSection>
  </section>;
}

export default PaperDollPanel;

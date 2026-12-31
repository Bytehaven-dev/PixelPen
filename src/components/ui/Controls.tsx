import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { tryParseColor } from "../../core/palette/color";
import { computeScrubValue, sliderFillPercent } from "../../core/uiControlMath";
import "./controls.css";

export type SegmentOption<T extends string> = {
  value: T;
  label?: string;
  icon?: ReactNode;
  title?: string;
  disabled?: boolean;
};

/** Segmented control with a fast, spring-sliding active pill indicator. */
export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  size = "sm",
  fullWidth = false,
  className = "",
  disabled = false,
}: {
  value: T;
  options: readonly SegmentOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  size?: "xs" | "sm" | "md";
  fullWidth?: boolean;
  className?: string;
  disabled?: boolean;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [indicator, setIndicator] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  const activeIndex = Math.max(0, options.findIndex((opt) => opt.value === value));

  useLayoutEffect(() => {
    const rail = railRef.current;
    const activeButton = btnRefs.current[activeIndex];
    if (!rail || !activeButton) return;
    const measure = () => {
      const left = activeButton.offsetLeft;
      const width = activeButton.offsetWidth;
      if (width > 0) {
        setIndicator((prev) =>
          prev.left === left && prev.width === width && prev.ready
            ? prev
            : { left, width, ready: true },
        );
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(rail);
    observer.observe(activeButton);
    return () => observer.disconnect();
  }, [activeIndex, options.length, size, fullWidth]);

  return (
    <div
      ref={railRef}
      role="radiogroup"
      aria-label={ariaLabel}
      className={`pp-seg pp-seg-${size}${fullWidth ? " pp-seg-full" : ""}${className ? " " + className : ""}`}
      data-disabled={disabled || undefined}
      onKeyDown={(event) => {
        if (disabled) return;
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const enabledIndices = options
          .map((opt, idx) => (opt.disabled ? -1 : idx))
          .filter((idx) => idx >= 0);
        if (!enabledIndices.length) return;
        const pos = Math.max(0, enabledIndices.indexOf(activeIndex));
        const nextIdx = event.key === "Home"
          ? enabledIndices[0]
          : event.key === "End"
            ? enabledIndices[enabledIndices.length - 1]
            : enabledIndices[(pos + (event.key === "ArrowLeft" ? -1 : 1) + enabledIndices.length) % enabledIndices.length];
        if (options[nextIdx].value !== value) onChange(options[nextIdx].value);
        btnRefs.current[nextIdx]?.focus();
      }}
    >
      {indicator.ready && (
        <span
          className="pp-seg-pill"
          aria-hidden="true"
          style={{ left: indicator.left, width: indicator.width }}
        />
      )}
      {options.map((option, index) => {
        const selected = option.value === value;
        const isDisabled = disabled || Boolean(option.disabled);
        return (
          <button
            key={option.value}
            ref={(el) => { btnRefs.current[index] = el; }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option.title ?? option.label ?? option.value}
            data-tip={option.title}
            tabIndex={selected ? 0 : -1}
            disabled={isDisabled}
            className={"pp-seg-btn" + (selected ? " is-active" : "")}
            onClick={() => { if (!isDisabled && option.value !== value) onChange(option.value); }}
          >
            {option.icon}
            {option.label && <span>{option.label}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** Tactile pill switch replacing raw browser checkboxes in forms and dialogs. */
export function ToggleSwitch({
  checked,
  onChange,
  label,
  hint,
  disabled = false,
  className = "",
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  hint?: string;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  return (
    <label htmlFor={id} className={`pp-switch${disabled ? " is-disabled" : ""}${className ? " " + className : ""}`}>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        className={"pp-switch-track" + (checked ? " is-on" : "")}
        onClick={() => { if (!disabled) onChange(!checked); }}
      >
        <span className="pp-switch-thumb" aria-hidden="true" />
      </button>
      <span className="pp-switch-copy">
        <span className="pp-switch-label">{label}</span>
        {hint && <span className="pp-switch-hint">{hint}</span>}
      </span>
    </label>
  );
}

/** Compact toolbar toggle chip with icon and crisp active highlight. */
export function ToggleChip({
  checked,
  onChange,
  label,
  icon,
  title,
  disabled = false,
  className = "",
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  icon?: ReactNode;
  title?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`pp-chip${checked ? " is-on" : ""}${className ? " " + className : ""}`}
      aria-pressed={checked}
      aria-label={title ?? label}
      data-tip={title}
      disabled={disabled}
      onClick={() => { if (!disabled) onChange(!checked); }}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

export type VisualSelectOption<T extends string> = {
  value: T;
  label: string;
  icon?: ReactNode;
  group?: string;
  description?: string;
  disabled?: boolean;
  /** A command such as reopening the custom matrix editor can run without changing the value. */
  onReselect?: () => void;
};

/** Custom dark-styled dropdown replacing native <select>, supporting icons, glyphs, groups, and top-layer dialogs. */
export function VisualSelect<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder,
  disabled = false,
  size = "sm",
  className = "",
  align = "left",
  focusAfterSelect = "trigger",
}: {
  value: T;
  options: readonly VisualSelectOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  placeholder?: string;
  disabled?: boolean;
  size?: "xs" | "sm" | "md";
  className?: string;
  align?: "left" | "right";
  focusAfterSelect?: "trigger" | "canvas";
}) {
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const [position, setPosition] = useState<{ left: number; top: number; minWidth: number; maxHeight: number; upward: boolean }>({
    left: 0,
    top: 0,
    minWidth: 120,
    maxHeight: 280,
    upward: false,
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const handledPointer = useRef<number | null>(null);
  const listId = useId();

  const current = options.find((opt) => opt.value === value);

  const grouped = useMemo(() => {
    const out: Array<{ group?: string; items: Array<{ option: VisualSelectOption<T>; index: number }> }> = [];
    for (let index = 0; index < options.length; index++) {
      const option = options[index];
      const last = out.at(-1);
      if (last && last.group === option.group) {
        last.items.push({ option, index });
      } else {
        out.push({ group: option.group, items: [{ option, index }] });
      }
    }
    return out;
  }, [options]);

  const groupHeaderCount = grouped.filter((section) => Boolean(section.group)).length;

  function computeGeometry(measuredWidth?: number, measuredHeight?: number) {
    const trigger = triggerRef.current;
    if (!trigger) return null;
    const dialogHost = trigger.closest("dialog");
    if (dialogHost && typeof dialogHost.getAnimations === "function") {
      for (const anim of dialogHost.getAnimations()) anim.finish();
    }
    const rect = trigger.getBoundingClientRect();
    const minWidth = Math.round(Math.max(rect.width, 132));
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const estHeight = Math.min(300, options.length * 29 + groupHeaderCount * 24 + 14);
    const upward = spaceBelow < estHeight && spaceAbove > spaceBelow;
    const maxHeight = Math.round(Math.max(120, Math.min(300, upward ? spaceAbove : spaceBelow)));
    const popoverWidth = Math.round(Math.max(minWidth, measuredWidth ?? minWidth));
    const rawLeft = align === "right" ? rect.right - popoverWidth : rect.left;
    const left = Math.round(Math.max(6, Math.min(rawLeft, window.innerWidth - popoverWidth - 6)));
    const popoverHeight = Math.round(Math.min(maxHeight, measuredHeight ?? estHeight));
    const top = upward
      ? Math.round(Math.max(6, rect.top - 4 - popoverHeight))
      : Math.round(rect.bottom + 4);
    return { left, top, minWidth, maxHeight, upward };
  }

  function openMenu() {
    const trigger = triggerRef.current;
    if (!trigger || trigger.matches(":disabled")) return;
    // Pointer down suppresses native focus. Keep all listbox keys on the combobox.
    trigger.focus({ preventScroll: true });
    const nextPos = computeGeometry();
    if (nextPos) setPosition(nextPos);
    const currentIndex = options.findIndex((opt) => opt.value === value && !opt.disabled);
    setHighlight(currentIndex >= 0 ? currentIndex : options.findIndex((opt) => !opt.disabled));
    setOpen(true);
  }

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const list = listRef.current;
    if (!open || !trigger || !list) return;
    const reposition = () => {
      const nextPos = computeGeometry(list.offsetWidth, list.offsetHeight);
      if (!nextPos) return;
      setPosition((prev) => (
        prev.left === nextPos.left
        && prev.top === nextPos.top
        && prev.minWidth === nextPos.minWidth
        && prev.maxHeight === nextPos.maxHeight
        && prev.upward === nextPos.upward
          ? prev
          : nextPos
      ));
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    observer.observe(trigger);
    observer.observe(list);
    return () => observer.disconnect();
  }, [open, align, options.length, groupHeaderCount]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: Event) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || listRef.current?.contains(target)) return;
      setOpen(false);
    };
    const pages = triggerRef.current?.closest<HTMLElement>(".control-pages .control-fields, .pp-timeline-tools-inner");
    const openingRect = triggerRef.current?.getBoundingClientRect();
    // Wheel intent still dismisses the list at the last page, where no scroll event fires.
    const onPageWheel = (event: WheelEvent) => {
      if ((event.deltaX || event.deltaY) && !event.ctrlKey && !event.defaultPrevented) setOpen(false);
    };
    const onScroll = (event: Event) => {
      // The fixed list only loses its anchor when an ancestor moves the trigger.
      // Scrolling it into view can queue an event *before* the press, even in a dialog.
      const trigger = triggerRef.current;
      if (!trigger || !(event.target instanceof Node) || !event.target.contains(trigger)) return;
      const rect = trigger.getBoundingClientRect();
      if (rect.left !== openingRect?.left || rect.top !== openingRect?.top) setOpen(false);
    };
    const onResize = () => setOpen(false);
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("focusin", onOutside, true);
    pages?.addEventListener("wheel", onPageWheel, { passive: true });
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("focusin", onOutside, true);
      pages?.removeEventListener("wheel", onPageWheel);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || highlight < 0) return;
    const list = listRef.current;
    const item = list?.querySelector<HTMLButtonElement>(`[data-vs-idx="${highlight}"]`);
    if (!list || !item) return;
    const top = item.offsetTop;
    const bottom = top + item.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [open, highlight]);

  function moveHighlight(step: number) {
    if (!options.length) return;
    const base = highlight < 0 ? (step > 0 ? -1 : 0) : highlight;
    for (let tries = 1; tries <= options.length; tries++) {
      const candidate = (base + step * tries + options.length) % options.length;
      if (!options[candidate].disabled) {
        setHighlight(candidate);
        return;
      }
    }
  }

  function selectIndex(idx: number) {
    const opt = options[idx];
    if (!opt || opt.disabled || triggerRef.current?.matches(":disabled")) return;
    const changed = opt.value !== value;
    if (changed) onChange(opt.value);
    else opt.onReselect?.();
    setOpen(false);
    // pickTool focuses the active canvas only if the tool switch succeeds.
    if (!changed || focusAfterSelect === "trigger") triggerRef.current?.focus({ preventScroll: true });
  }

  const portalHost = open ? (triggerRef.current?.closest("dialog") ?? document.body) : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        data-shortcuts-local={open || undefined}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && options[highlight] ? `${listId}-option-${highlight}` : undefined}
        aria-haspopup="listbox"
        disabled={disabled}
        className={`pp-select pp-select-${size}${open ? " is-open" : ""}${className ? " " + className : ""}`}
        onPointerDown={(event) => {
          if (disabled || event.button !== 0 || event.isPrimary === false) return;
          event.preventDefault();
          handledPointer.current = event.pointerId;
          if (open) setOpen(false);
          else openMenu();
        }}
        onPointerCancel={(event) => {
          if (handledPointer.current === event.pointerId) handledPointer.current = null;
        }}
        onClick={(event) => {
          // A click following pointerdown belongs to that press, however long it lasted.
          // Keyboard and assistive activation can also send a standalone click.
          const pointer = handledPointer.current;
          handledPointer.current = null;
          const click = event.nativeEvent as MouseEvent & Partial<PointerEvent>;
          if (disabled || (pointer !== null && (click?.pointerType ? click.pointerId === pointer : event.detail > 0))) return;
          if (open) setOpen(false);
          else openMenu();
        }}
        onKeyDown={(event) => {
          if (disabled) return;
          // Native undo can refocus the last edited field even after it has blurred.
          if (open && (event.ctrlKey || event.metaKey) && !event.altKey && /^[zy]$/i.test(event.key)) {
            event.preventDefault();
            event.stopPropagation();
          } else if (event.key === "ArrowDown") {
            event.preventDefault();
            if (!open) openMenu();
            else moveHighlight(1);
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) openMenu();
            else moveHighlight(-1);
          } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (!open) openMenu();
            else if (highlight >= 0) selectIndex(highlight);
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            triggerRef.current?.focus({ preventScroll: true });
          } else if (event.key === "Tab" && open) {
            setOpen(false);
          }
        }}
      >
        {current?.icon && <span className="pp-select-icon" aria-hidden="true">{current.icon}</span>}
        <span className="pp-select-value">{current?.label ?? placeholder ?? ""}</span>
        <ChevronDown className="pp-select-caret" size={12} aria-hidden="true" />
      </button>
      {open && portalHost && createPortal(
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={ariaLabel}
          className={"pp-select-popover" + (position.upward ? " is-upward" : "")}
          // Padding and group labels must keep keyboard focus on the combobox too.
          onMouseDown={(event) => event.preventDefault()}
          onMouseLeave={() => setHighlight(-1)}
          style={{
            left: position.left,
            top: position.top,
            minWidth: position.minWidth,
            maxHeight: position.maxHeight,
          }}
        >
          {grouped.map((section, sectionIndex) => (
            <div key={section.group ?? `g-${sectionIndex}`} className="pp-select-group">
              {section.group && <div className="pp-select-group-label">{section.group}</div>}
              {section.items.map(({ option, index }) => {
                const selected = option.value === value;
                const focused = index === highlight;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    id={`${listId}-option-${index}`}
                    tabIndex={-1}
                    aria-selected={selected}
                    disabled={option.disabled}
                    data-vs-idx={index}
                    className={
                      "pp-select-option"
                      + (selected ? " is-selected" : "")
                      + (focused ? " is-highlighted" : "")
                    }
                    // Opening or scrolling the list under a stationary pointer must not change Enter's target.
                    onMouseMove={() => { if (!option.disabled && highlight !== index) setHighlight(index); }}
                    onClick={() => selectIndex(index)}
                  >
                    {option.icon && <span className="pp-select-opt-icon" aria-hidden="true">{option.icon}</span>}
                    <span className="pp-select-opt-copy">
                      <span className="pp-select-opt-label">{option.label}</span>
                      {option.description && <span className="pp-select-opt-desc">{option.description}</span>}
                    </span>
                    {selected && <Check size={13} className="pp-select-check" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          ))}
        </div>,
        portalHost,
      )}
    </>
  );
}

// React delegates wheel events passively. Prevent the browser's extra numeric step
// for focused vertical ticks, leaving horizontal scrolling to the toolbar.
function guardNativeWheel(input: HTMLInputElement | null) {
  if (!input) return;
  const guard = (event: WheelEvent) => {
    if (event.deltaY && document.activeElement === input) event.preventDefault();
  };
  input.addEventListener("wheel", guard, { passive: false });
  return () => input.removeEventListener("wheel", guard);
}

/** Scrubbable numeric capsule (drag label horizontally or wheel/type for precision). */
export function ScrubNumber({
  label,
  ariaLabel,
  prefix,
  unit,
  value,
  min,
  max,
  step = 1,
  onChange,
  resetValue,
  validation,
  disabled = false,
  compact = false,
  className = "",
}: {
  label?: string;
  ariaLabel?: string;
  prefix?: ReactNode;
  unit?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  resetValue?: number;
  /** Opt in when clamping or rounding could change the meaning of the setting. */
  validation?: { invalid: boolean; description: string; onInvalidChange: (invalid: boolean) => void; explicitMin?: boolean };
  disabled?: boolean;
  compact?: boolean;
  className?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startValue: number; moved: boolean } | null>(null);

  const clampAndRound = (raw: number) => {
    const clamped = Math.min(max, Math.max(min, raw));
    const precision = Math.max(0, (String(step).split(".")[1] ?? "").length);
    return Number(clamped.toFixed(precision));
  };

  function commitText(input: HTMLInputElement) {
    const raw = input.value;
    if (draft === null && raw === String(value)) return;
    const parsed = Number(raw);
    const invalid = raw.trim() === "" || !Number.isFinite(parsed)
      || (!!validation && (!input.validity.valid || parsed !== clampAndRound(parsed)));
    validation?.onInvalidChange(invalid);
    if (!invalid) {
      const next = clampAndRound(parsed);
      if (next !== value) onChange(next);
    }
    setDraft(null);
  }

  function handleHandleDown(event: ReactPointerEvent<HTMLSpanElement>) {
    if (disabled || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startValue: value, moved: false };
    setScrubbing(true);
  }

  function handleHandleMove(event: ReactPointerEvent<HTMLSpanElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    if (!drag.moved && Math.abs(dx) < 2) return;
    drag.moved = true;
    const pps = event.shiftKey ? 2 : event.altKey ? 14 : 6;
    const next = computeScrubValue(drag.startValue, dx, min, max, step, pps);
    if (next !== value) onChange(next);
  }

  function handleHandleUp(event: ReactPointerEvent<HTMLSpanElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setScrubbing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  return (
    <span
      className={`pp-scrub${compact ? " pp-scrub-compact" : ""}${scrubbing ? " is-scrubbing" : ""}${disabled ? " is-disabled" : ""}${className ? " " + className : ""}`}
    >
      {(prefix || label) && (
        <span
          className="pp-scrub-handle"
          onDoubleClick={() => {
            if (disabled || resetValue === undefined) return;
            // The handle keeps input focus. Discard pending text so blur cannot undo the reset.
            setDraft(null);
            onChange(resetValue);
          }}
          onPointerDown={handleHandleDown}
          onPointerMove={handleHandleMove}
          onPointerUp={handleHandleUp}
          onPointerCancel={handleHandleUp}
        >
          {prefix}
          {label && <span className="pp-scrub-label">{label}</span>}
        </span>
      )}
      <input
        type="number"
        className="pp-scrub-input mono"
        ref={guardNativeWheel}
        aria-label={ariaLabel ?? label ?? unit ?? "value"}
        aria-invalid={validation?.invalid || undefined}
        aria-describedby={validation?.description}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={draft ?? (Number.isFinite(value) ? value : "")}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={(event) => commitText(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            // An untouched initial field must not consume the dialog's Escape shortcut.
            if (draft === null && event.currentTarget.closest("dialog[open]")) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.value = String(value);
            event.currentTarget.blur();
          }
        }}
        onWheel={(event) => {
          if (disabled || document.activeElement !== event.currentTarget || !event.deltaY || draft !== null) return;
          const mult = event.shiftKey ? 5 : 1;
          const next = clampAndRound(value + (event.deltaY < 0 ? step : -step) * mult);
          // Reaching the minimum can disable scheduled recovery and requires typed confirmation.
          if (validation?.explicitMin && next === min) return;
          if (next !== value) onChange(next);
        }}
      />
      {unit && <span className="pp-scrub-unit mono" aria-hidden="true">{unit}</span>}
    </span>
  );
}

/** Styled progress-filled slider with crisp hover thumb and optional semantic gradient tracks. */
export function FillSlider({
  label,
  value,
  min,
  max,
  step = 1,
  displayValue,
  onChange,
  onCommit,
  disabled = false,
  trackStyle,
  className = "",
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  displayValue?: string;
  onChange: (value: number) => void;
  onCommit?: () => void;
  disabled?: boolean;
  trackStyle?: "accent" | "hue" | "saturation" | "value" | "contrast";
  className?: string;
}) {
  const pct = sliderFillPercent(value, min, max);
  return (
    <label className={`pp-slider${trackStyle ? ` pp-slider-${trackStyle}` : ""}${disabled ? " is-disabled" : ""}${className ? " " + className : ""}`}>
      <span className="pp-slider-head">
        <span className="pp-slider-label">{label}</span>
        <output className="pp-slider-output mono">{displayValue ?? String(value)}</output>
      </span>
      <input
        type="range"
        className="pp-slider-input"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        style={{ "--fill-pct": `${pct}%` } as CSSProperties}
        onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
        onPointerUp={onCommit}
        onPointerCancel={onCommit}
        onKeyUp={onCommit}
        onBlur={onCommit}
      />
    </label>
  );
}

function chipHex(value: string) {
  const packed = tryParseColor(value);
  if (packed === undefined) return;
  const rgba = packed.toString(16).padStart(8, "0").toUpperCase();
  return "#" + rgba.slice(0, value.trim().replace(/^#/, "").length);
}

/** Composite color chip + mono hex field with optional quick FG/BG pickers. */
export function ColorChipInput({
  label,
  value,
  onChange,
  quickColors,
  disabled = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  quickColors?: ReadonlyArray<{ label: string; color: string }>;
  disabled?: boolean;
}) {
  const swatch = chipHex(value);
  return (
    <div className="pp-color-field">
      <div className="pp-color-field-head">
        <span>{label}</span>
        {quickColors && quickColors.length > 0 && (
          <span className="pp-color-quick">
            {quickColors.map((item) => (
              <button
                key={item.label}
                type="button"
                className="pp-color-mini checker checker-slate"
                aria-label={item.label}
                data-tip={item.label}
                disabled={disabled}
                onClick={() => onChange(item.color)}
              >
                <span style={{ backgroundColor: chipHex(item.color) }} />
              </button>
            ))}
          </span>
        )}
      </div>
      <div className="pp-color-input-row">
          <label className="pp-color-swatch checker checker-slate">
          <span style={{ backgroundColor: swatch }} />
          <input
            type="color"
              aria-label={label + " · RGB"}
            value={swatch?.slice(0, 7) ?? "#000000"}
            disabled={disabled}
            onChange={(event) => onChange((event.currentTarget.value + (swatch?.slice(7) ?? "")).toUpperCase())}
          />
        </label>
        <input
          type="text"
          className="mono"
          value={value}
          maxLength={9}
          spellCheck={false}
          disabled={disabled}
          pattern="#?[a-fA-F0-9]{6}([a-fA-F0-9]{2})?"
          aria-invalid={!swatch}
          required
          aria-label={label}
          onChange={(event) => onChange(event.currentTarget.value.trim())}
        />
      </div>
    </div>
  );
}

/** Smooth grid-rows accordion container (0fr <-> 1fr) with crisp chevron rotation. */
export function CollapsibleSection({
  open,
  children,
  className = "",
  id,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <div id={id} className={`pp-collapse${open ? " is-open" : ""}${className ? " " + className : ""}`} aria-hidden={!open} inert={!open}>
      <div className="pp-collapse-inner">{children}</div>
    </div>
  );
}

/** Rotating collapse chevron icon helper. */
export function CollapseChevron({ open, size = 14 }: { open: boolean; size?: number }) {
  return <ChevronRight size={size} className={"pp-chevron" + (open ? " is-open" : "")} aria-hidden="true" />;
}

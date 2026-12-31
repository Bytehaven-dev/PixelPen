import { recordDiagnostic } from "../core/diagnostics";
import type { Result } from "../core/errors";
import { useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, Check, Compass, FileImage, PaintBucket, Palette, Pause, Pencil, PictureInPicture2, Play, Undo2, X } from "lucide-react";
import type { HEART_INK, HeartProgress } from "../core/heartPractice";
import type { FoxSwatch } from "../core/foxPractice";
import { computeSpotlightRect, computeTourPopoverPosition, HOME_TOUR_STEPS, MATERIAL_ONBOARDING_STEPS, ONBOARDING_STEPS } from "../core/onboarding";
import type { TourPlacement, TourRect, TourStep } from "../core/onboarding";
import type { Locale } from "../core/settings";
import { activeBindings, shortcutLabel } from "../shortcuts";
import type { Tool } from "../shortcuts";
import { TourMotionStage } from "./TourMotionStage";
import "./foxPractice.css";

export type OnboardingTourProps = {
  home: boolean;
  material3d: boolean;
  firstRun?: boolean;
  locale: Locale;
  onComplete: () => void;
  onStartTour?: () => void;
  onSample: (signal: AbortSignal, mode: "practice" | "tour") => Promise<Result<void>>;
  onHeart: () => void;
};

type HeartControls = {
  progress: HeartProgress;
  tool: Tool;
  choose: (tool: keyof typeof HEART_INK) => void;
  undo?: () => void;
  refBoardOpen?: boolean;
  referenceCue?: boolean;
  toggleRefBoard?: () => void;
};

type PracticeProps = {
  practice: "scarf" | "play" | "export" | "heart";
  heart?: HeartControls;
  locale: Locale;
  onComplete: () => void;
  onExport: () => void;
  playing: boolean;
  onTogglePlay?: () => void;
  onPlayAll?: () => void;
  swatches?: readonly FoxSwatch[];
  onRestorePalette?: () => void;
  onVariant: (id: string) => void;
};

function guardGuideEnter(event: KeyboardEvent) {
  if (event.key !== "Enter" || event.defaultPrevented || event.nativeEvent.isComposing) return;
  if (event.repeat) { event.preventDefault(); return; }

  // A native click can unmount the entire tour and restore focus to New project.
  // Suppress only repeats of this press, even after the original button disappears.
  const held = new AbortController();
  const options = { capture: true, signal: held.signal };
  const code = event.code;
  function guard(key: globalThis.KeyboardEvent) {
    if (key.key !== "Enter" || key.code !== code) return;
    if (key.type === "keyup" || !key.repeat) return held.abort();
    key.preventDefault();
    key.stopPropagation();
  }
  window.addEventListener("keydown", guard, options);
  window.addEventListener("keyup", guard, options);
  window.addEventListener("blur", () => held.abort(), { signal: held.signal });
}

function PracticeSteps({ step, total = 3, en, title }: { step: number; total?: number; en: boolean; title: string }) {
  return <span key={step} className="pp-practice-steps">
    <span className="mono" aria-label={en ? `Step ${step} of ${total}` : `第 ${step} 步，共 ${total} 步`}>{step} / {total}</span>
    <strong>{title}</strong>
  </span>;
}

function PracticeExit({ en, onComplete }: { en: boolean; onComplete: () => void }) {
  const exit = en ? "Exit practice and keep artwork" : "退出跟练，保留画稿";
  return <button type="button" className="icon-button pp-tour-close" aria-label={exit} data-tip={exit} onClick={onComplete}>
    <X aria-hidden />
  </button>;
}

function HeartPractice({ heart, locale, onComplete, onExport }: PracticeProps & { heart: HeartControls }) {
  const en = locale === "en-US";
  const { progress, tool, choose, undo, refBoardOpen, toggleRefBoard } = heart;
  const ready = progress.state === "closed";
  const spill = progress.state === "spill";
  const done = progress.state === "filled" || progress.state === "custom";
  const filling = ready && tool === "fill";
  const step = done ? 3 : ready || spill ? 2 : 1;
  const title = done ? (en ? "Export" : "导出") : ready || spill ? (en ? "Fill" : "填色") : (en ? "Outline" : "勾线");
  const refTip = refBoardOpen ? (en ? "Hide reference" : "收起参考图") : (en ? "Show reference" : "显示参考图");
  const hint = progress.state === "custom" ? (en ? "Export when your drawing is ready." : "画好后就可以导出。")
    : done ? (en ? "Try 8× for a larger PNG." : "想把小图放大分享，导出时选 8×。")
    : spill ? (en ? "Undo the spill, then fill inside." : "颜色溢出了，撤销后再点轮廓里面。")
    : filling ? (en ? "Click an empty cell inside." : "用油漆桶点轮廓里面的空白格。")
    : ready ? (en ? "Outline closed. Switch to the bucket." : "轮廓闭合了，换油漆桶填色。")
    : tool !== "pencil" ? (en ? "Switch to the pencil to draw." : "切回铅笔，继续勾线。")
    : !refBoardOpen || !heart.referenceCue ? (en ? "Draw any closed shape." : "用铅笔画一个闭合的轮廓。")
    : progress.state === "open" ? (en ? "Join the ends to close the outline." : "沿着轮廓画，让首尾接起来。")
    : (en ? "Start at the blue square on the reference." : "从参考图的蓝框开始，逐格画出心形。");
  return <section className="pp-practice-strip pp-heart-practice" data-step={done ? "export" : ready || spill ? "fill" : "outline"}
    aria-label={en ? "Draw your first heart" : "画第一颗心"}>
    <div className="pp-practice-guide" role="status" aria-atomic="true">
      <PracticeSteps step={step} en={en} title={title} />
      <span className="pp-practice-hint">{hint}</span>
    </div>
    <div className="pp-practice-actions">
      {toggleRefBoard && <button type="button" className={"secondary pp-tour-btn pp-practice-ref" + (refBoardOpen ? " is-active" : "")}
        aria-pressed={Boolean(refBoardOpen)} aria-label={en ? "Reference" : "参考图"} data-tip={refTip} onClick={toggleRefBoard}>
        <PictureInPicture2 size={14} aria-hidden /><span>{en ? "Reference" : "参考图"}</span>
      </button>}
      {done ? <button type="button" className="primary pp-tour-btn" onClick={onExport}>
        <FileImage size={14} aria-hidden />{en ? "Export PNG" : "导出 PNG"}
      </button> : spill && undo ? <button type="button" className="secondary pp-tour-btn" onClick={undo}>
        <Undo2 size={14} aria-hidden />{en ? "Undo" : "撤销"}
      </button> : ready && !filling ? <button type="button" className="primary pp-tour-btn" onClick={() => choose("fill")}>
        <PaintBucket size={14} aria-hidden />{en ? "Use bucket" : "用油漆桶"}
      </button> : tool !== "pencil" ? <button type="button" className="secondary pp-tour-btn" onClick={() => choose("pencil")}>
        <Pencil size={14} aria-hidden />{en ? "Pencil" : "用铅笔"}
      </button> : null}
      <PracticeExit en={en} onComplete={onComplete} />
    </div>
  </section>;
}

const scarfColorsEn: Readonly<Record<string, string>> = {
  "#FF6688": "Cherry pink", "#9281DE": "Iris purple", "#E69939": "Amber",
};

// Keep the real palette and timeline accessible, even when the user has hidden a panel.
function FoxPractice({ practice, locale, playing, onTogglePlay, onPlayAll, swatches, onRestorePalette, onVariant, onComplete, onExport }: PracticeProps) {
  const en = locale === "en-US";
  const focusAfterSwatch = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Only follow a swatch activated here. The inspector keeps its own focus.
    const actions = focusAfterSwatch.current;
    focusAfterSwatch.current = null;
    if (!actions || document.activeElement !== document.body) return;
    const buttons = actions.querySelectorAll<HTMLButtonElement>("button:enabled");
    [...buttons].find(button => button.getClientRects().length)?.focus({ preventScroll: true });
  }, [practice]);
  const play = onPlayAll ?? onTogglePlay;
  const total = play ? 3 : 2;
  const step = practice === "scarf" ? 1 : practice === "play" ? 2 : total;
  const title = practice === "scarf" ? (en ? "Scarf" : "围巾换色") : practice === "play" ? (en ? "Preview" : "预览") : (en ? "Export" : "导出");
  useLayoutEffect(() => {
    if (practice !== "scarf") return;
    const colors = document.querySelector(".inspector-colors");
    if (!colors) return;
    const reveal = () => colors.querySelector<HTMLElement>(".palette-selectors")
      ?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    const observer = new ResizeObserver(reveal);
    observer.observe(colors);
    reveal();
    return () => observer.disconnect();
  }, [practice]);
  // Reuse the first button when restoring the swatches so it keeps keyboard focus.
  const choices = onRestorePalette ? [null] : swatches?.slice(0, 3);
  const pause = playing && !onPlayAll;
  const playLabel = onPlayAll ? (en ? "Play all" : "全部播放") : pause ? (en ? "Pause" : "暂停") : (en ? "Play" : "播放");
  return <section className="pp-practice-strip pp-fox-practice" data-step={practice} data-recovery={!swatches?.length || !!onPlayAll || undefined}
    aria-label={en ? "Forest Courier practice" : "林间邮差跟练"}>
    <div className="pp-practice-guide" role="status" aria-atomic="true">
      <PracticeSteps step={step} total={total} en={en} title={title} />
      <span className="pp-practice-hint">
        {onRestorePalette ? (en ? "This palette can’t recolor the scarf." : "当前配色无法给围巾换色。")
          : !swatches?.length ? (en ? "Show the scarf layer or pick another frame." : "请显示围巾图层或换一帧。")
          : practice === "scarf" ? (en ? "Pick a color here or in Palette skin." : "选一个颜色，也可以在调色板里切换皮肤。")
          : !play ? (en ? "Only one frame remains. Export it as a PNG." : "只剩一帧，可以直接导出 PNG。")
          : onPlayAll ? (en ? "Only one frame is selected. Play all to preview." : "当前只播放一帧，点「全部播放」预览动画。")
          : practice === "play" ? (en ? "Play the animation to see the new scarf." : "播放动画，看看换色后的围巾。")
          : playing ? (en ? "Pause on a frame you like." : "看到喜欢的一帧就暂停。")
          : (en ? "Pick a frame on the timeline." : "在时间轴上选一帧，导出 PNG。")}
      </span>
    </div>
    <div className="pp-practice-actions" onKeyDown={guardGuideEnter}
      onClickCapture={event => {
        if ((event.target as Element).closest(".pp-practice-swatch")) focusAfterSwatch.current = event.currentTarget;
      }}>
      {practice === "scarf" && choices?.map((swatch, slot) => {
        if (!swatch) return <button type="button" key={slot} className="primary pp-tour-btn" onClick={onRestorePalette}>
          <Palette size={14} aria-hidden />{en ? "Restore sample palette" : "恢复示例配色"}
        </button>;
        const { id, name, color } = swatch;
        const swatchLabel = en && color ? `${scarfColorsEn[color.toUpperCase()] ?? color} · ${name}` : name;
        return <button type="button" key={slot} className="pp-practice-swatch" aria-label={swatchLabel} data-tip={swatchLabel}
          onClick={() => onVariant(id)}><span style={{ backgroundColor: color }} /></button>;
      })}
      {practice === "export" && <button className="primary pp-tour-btn" type="button" onClick={onExport}>
        <FileImage size={14} aria-hidden />{en ? "Export PNG" : "导出当前帧 PNG"}
      </button>}
      {practice !== "scarf" && play && <button type="button" className={(pause || practice === "export" ? "secondary" : "primary") + " pp-tour-btn pp-practice-play"}
        onClick={play}>
        {pause ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}{playLabel}
      </button>}
      <PracticeExit en={en} onComplete={onComplete} />
    </div>
  </section>;
}

// The welcome strip and the tour share cancellation, retry and duplicate-click handling.
function useGuideSample(onSample: OnboardingTourProps["onSample"]) {
  const [loading, setLoading] = useState<"practice" | "tour" | null>(null);
  const [error, setError] = useState(false);
  const attempt = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => { attempt.current?.abort(); }, []);
  async function start(mode: "practice" | "tour") {
    if (attempt.current) return;
    const controller = new AbortController();
    attempt.current = controller;
    setLoading(mode);
    setError(false);
    try {
      const result = await onSample(controller.signal, mode);
      if (result.ok) return;
      if (!controller.signal.aborted) setError(result.error.kind !== "cancelled");
    } catch (cause) {
      if (controller.signal.aborted) return;
      recordDiagnostic("practice.load", cause);
      setError(true);
    }
    if (!controller.signal.aborted) {
      attempt.current = null;
      setLoading(null);
    }
  }
  return { start, loading, error, cancel: () => attempt.current?.abort() };
}

function FirstRunCoach({ locale, onComplete, onStartTour, onSample, onHeart }: OnboardingTourProps) {
  const en = locale === "en-US";
  const { loading, start, error, cancel } = useGuideSample(onSample);
  return <aside className="pp-welcome-coach" aria-label={en ? "Quick start" : "快速上手"} onKeyDown={guardGuideEnter}>
    <TourMotionStage stepId="start" english={en} />
    <div className="pp-coach-copy">
      <strong>{en ? "Quick start" : "快速上手"}</strong>
      <p>{en ? "Try a short exercise and export your first PNG." : "跟着画一遍，导出你的第一张 PNG。"}</p>
    </div>
    <div className="pp-coach-actions">
      <button type="button" className="secondary pp-tour-heart" disabled={!!loading} onClick={onHeart}>
        <Pencil size={14} aria-hidden />{en ? "Draw a heart" : "画第一颗心"}
      </button>
      <button type="button" className="secondary pp-tour-practice" disabled={!!loading} onClick={() => void start("practice")}>
        <Palette size={14} aria-hidden />{loading ? (en ? "Opening…" : "正在打开…") : (en ? "Recolor a fox" : "给狐狸换色")}
      </button>
      <button type="button" className="secondary pp-coach-primary" disabled={!!loading} onClick={onStartTour}>
        <Compass size={14} aria-hidden />{en ? "Take a tour" : "功能导览"}
      </button>
    </div>
    <button type="button" className="icon-button pp-tour-close" aria-label={en ? "Dismiss" : "关闭提示"}
      data-tip={en ? "Don’t show again" : "关闭，不再提示"} onClick={() => { cancel(); onComplete(); }}>
      <X aria-hidden />
    </button>
    {error && <p className="pp-coach-error" role="alert">{en ? "Could not open the sample. Try again." : "示例未能打开，请重试。"}</p>}
  </aside>;
}

// Reserve a margin and a gap between the card and its target on either side.
function availableSpace(rect: TourRect) {
  return {
    width: Math.max(rect.x, innerWidth - rect.x - rect.width) - 28,
    height: Math.max(rect.y, innerHeight - rect.y - rect.height) - 28,
  };
}

function spotlight(step: TourStep, reveal = false) {
  if (!step.selector) return null;
  const target = document.querySelector<HTMLElement>(step.selector);
  if (!target || target.matches(":disabled, [aria-disabled=true]") || !target.getClientRects().length
    || getComputedStyle(target).visibility !== "visible") return null;
  const home = target.closest(".project-home");
  if (home && reveal) {
    // Align tall samples to an edge on short screens so the tour can fit above them.
    target.scrollIntoView({ block: target.matches(".sample-fox") ? "end" : "nearest", inline: "nearest", behavior: "instant" });
  }
  const box = target.getBoundingClientRect();
  if (!box.width || !box.height || (!home && (box.bottom <= 0 || box.top >= innerHeight || box.right <= 0 || box.left >= innerWidth))) return null;
  const rect = computeSpotlightRect(box, innerWidth, innerHeight, step.spotlightPadding ?? 4);
  const space = availableSpace(rect);
  return home || space.width >= 352 || space.height >= 190 ? rect : null;
}

export function OnboardingTour(props: OnboardingTourProps | PracticeProps) {
  if (!("practice" in props)) {
    return props.firstRun ? <FirstRunCoach {...props} /> : <TourDialog {...props} />;
  }
  return props.heart ? <HeartPractice {...props} heart={props.heart} /> : <FoxPractice {...props} />;
}

function TourDialog({ home, material3d, locale, onComplete, onSample, onHeart }: OnboardingTourProps) {
  const english = locale === "en-US";
  const tourSteps = home ? HOME_TOUR_STEPS : material3d ? MATERIAL_ONBOARDING_STEPS : ONBOARDING_STEPS;
  const [steps, setSteps] = useState<readonly TourStep[]>([]);
  const [selected, setSelected] = useState("");
  const [targetRect, setTargetRect] = useState<TourRect | null>(null);
  const { start, loading, error, cancel } = useGuideSample(onSample);
  const busy = !!loading;
  const [paused, setPaused] = useState(false);
  const layer = useRef<HTMLDialogElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const lastPlacement = useRef<{ step: TourStep; side: TourPlacement; width: number; height: number } | null>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const index = Math.max(0, steps.findIndex(item => item.id === selected));
  const step = steps[index];
  const isLast = index === steps.length - 1;
  const ready = !!step;

  useLayoutEffect(() => {
    if (!ready) return;
    const dialog = layer.current!;
    const scroller = document.querySelector(".project-home");
    const originalScroll = scroller?.scrollTop ?? 0;
    dialog.showModal();
    nextRef.current?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      if (scroller) scroller.scrollTop = originalScroll;
      if (document.activeElement === document.body) {
        document.querySelector<HTMLElement>(".project-home-action.primary, .doc-tab.current .doc-name")?.focus({ preventScroll: true });
      }
    };
  }, [ready]);

  useLayoutEffect(() => {
    // A Suspense reveal can change the size of a mounted node without adding
    // children. Recheck the actual target when layout is ready, even on a cold start.
    let observed: Element | null = null;
    let skin: Element | null = null;
    const visiblePalette = new Set<Element>();
    const refresh = () => {
      const target = document.querySelector(home ? ".project-home-action.primary" : ".inspector .palette-body.is-open");
      if (target !== observed) {
        if (home) {
          geometry.disconnect();
          if (target) geometry.observe(target);
        } else {
          palette.disconnect();
          visiblePalette.clear();
          skin = target?.querySelector('.palette-selectors [role="combobox"]:last-child:enabled') ?? null;
          if (skin) palette.observe(skin);
          target?.querySelectorAll(".palette-grid .swatch").forEach(swatch => palette.observe(swatch));
        }
        observed = target;
      }
      // The inspector can stay on screen while the skin picker or all swatches are clipped.
      const next = tourSteps.filter(item => {
        if (item.id === "inspector" && (!skin || !visiblePalette.has(skin) || visiblePalette.size < 2)) return false;
        return !item.selector || spotlight(item);
      });
      setSteps(old => old.length === next.length && old.every((item, i) => item === next[i]) ? old : next);
    };
    const geometry = new ResizeObserver(refresh);
    const palette = new IntersectionObserver(entries => {
      for (const { target, intersectionRatio, boundingClientRect } of entries) {
        if (intersectionRatio >= 0.98 && boundingClientRect.width && boundingClientRect.height) visiblePalette.add(target);
        else visiblePalette.delete(target);
      }
      refresh();
    }, { threshold: 0.98 });
    refresh();
    // Home and Timeline load independently. A resize can also replace the menu bar with its compact button.
    const observer = new MutationObserver(refresh);
    observer.observe(document.getElementById("root")!, { childList: true, subtree: true, attributes: true,
      attributeFilter: ["disabled", "data-collapsed", "hidden", "aria-hidden"] });
    // The theme may become visible after the lazily loaded home screen mounts.
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("resize", refresh);
    return () => {
      observer.disconnect();
      geometry.disconnect();
      palette.disconnect();
      window.removeEventListener("resize", refresh);
    };
  }, [home, tourSteps]);

  useLayoutEffect(() => {
    if (!step) return;
    const card = cardRef.current!;
    const dialog = layer.current!;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const measure = () => {
      const rect = spotlight(step, true);
      const room = rect && availableSpace(rect);
      const side = room && room.width >= 352 && (room.height < 300 || step.placement === "right" || step.placement === "left");
      const compactPractice = !!room && !side && room.height < 300;
      // Hand off focus before the motion toggle disappears, including live preference changes.
      const active = document.activeElement;
      const hidingMotion = (compactPractice || reducedMotion.matches) && active?.matches(".pp-tour-motion");
      if (active === document.body || active === dialog || hidingMotion) {
        const next = nextRef.current;
        (next?.disabled ? card.querySelector<HTMLButtonElement>(".pp-tour-close") : next)?.focus({ preventScroll: true });
      }
      card.toggleAttribute("data-compact-practice", compactPractice);
      card.style.maxWidth = room && side ? room.width + "px" : "";
      card.style.maxHeight = room && !side ? Math.max(compactPractice ? 136 : 196, room.height) + "px" : "";
      const width = card.offsetWidth, height = card.offsetHeight;
      const pos = computeTourPopoverPosition(rect, width, height, innerWidth, innerHeight, step.placement);
      // A larger card or a move to another side can pass over the spotlight.
      // Repeated measurements of the same layout should keep a slide in progress.
      const previous = lastPlacement.current;
      const canSlide = !!rect && !reducedMotion.matches && previous?.side === pos.actualPlacement
        && previous.width === width && previous.height === height;
      if (!canSlide || previous?.step !== step) dialog.toggleAttribute("data-slide", canSlide);
      lastPlacement.current = { step, side: pos.actualPlacement, width, height };
      card.style.left = pos.left + "px";
      card.style.top = pos.top + "px";
      setTargetRect(old => old?.x === rect?.x && old?.y === rect?.y && old?.width === rect?.width
        && old?.height === rect?.height ? old : rect);
    };
    const resize = () => {
      lastPlacement.current = null;
      measure();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(card);
    const target = step.selector && document.querySelector(step.selector);
    if (target) observer.observe(target);
    reducedMotion.addEventListener("change", measure);
    window.addEventListener("resize", resize);
    window.addEventListener("scroll", measure, true);
    return () => {
      observer.disconnect();
      reducedMotion.removeEventListener("change", measure);
      window.removeEventListener("resize", resize);
      window.removeEventListener("scroll", measure, true);
    };
  }, [step]);

  function go(to: number) {
    if (busy) return;
    if (!steps.length) return;
    if (to >= steps.length) { onComplete(); return; }
    if (to >= 0) setSelected(steps[to].id);
  }

  function dismiss() {
    cancel();
    onComplete();
  }

  function keyDown(event: KeyboardEvent<HTMLDialogElement>) {
    event.stopPropagation();
    guardGuideEnter(event);
    if (event.key === "Tab") {
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"))
        .filter(button => button.tabIndex >= 0 && button.getClientRects().length);
      if (!buttons.length) return;
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
      event.preventDefault();
      buttons[(i + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
    } else if (["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const to = event.key === "Home" ? 0 : event.key === "End" ? steps.length - 1
        : index + (event.key === "ArrowRight" ? 1 : -1);
      if (busy || to < 0 || to >= steps.length) return;
      if (document.activeElement?.matches(".pp-tour-dot")) {
        event.currentTarget.querySelectorAll<HTMLButtonElement>(".pp-tour-dot")[to]?.focus();
      }
      go(to);
    }
    // Enter and Space keep native button activation, including Skip, Back and the step dots.
  }

  function openFox(mode: "tour" | "practice") {
    layer.current?.querySelector<HTMLButtonElement>(".pp-tour-close")?.focus({ preventScroll: true });
    void start(mode);
  }

  if (!step) return null;
  const bindings = activeBindings();
  const motionLabel = paused ? (english ? "Play demo" : "播放演示") : (english ? "Pause demo" : "暂停演示");
  return createPortal(
    <dialog ref={layer} className="pp-tour-layer" aria-modal="true" aria-labelledby="tour-title"
      onCancel={event => { event.preventDefault(); dismiss(); }} onKeyDown={keyDown}>
      {targetRect ? (
        <div className="pp-tour-spotlight" aria-hidden="true"
          style={{ left: targetRect.x, top: targetRect.y, width: targetRect.width, height: targetRect.height,
            borderRadius: step.spotlightRadius ?? 12 }} />
      ) : <div className="pp-tour-scrim" aria-hidden="true" />}
      <div ref={cardRef} className={"pp-tour-card" + (!step.selector ? " is-hero" : "")} data-step={step.id}
        data-paused={paused || undefined}>
        <div className="pp-tour-head">
          <h3 className="pp-tour-title" id="tour-title" aria-live="polite">{english ? step.titleEn : step.titleZh}</h3>
          <span className="pp-tour-counter mono">{index + 1} / {steps.length}</span>
          <button type="button" className="icon-button pp-tour-motion" aria-label={motionLabel} data-tip={motionLabel}
            onClick={() => setPaused(value => !value)}>
            {paused ? <Play size={14} aria-hidden /> : <Pause size={14} aria-hidden />}
          </button>
          <button type="button" className="icon-button pp-tour-close" aria-label={english ? "Skip tour" : "跳过引导"}
            data-tip={english ? "Skip tour (Esc)" : "跳过引导 (Esc)"} onClick={dismiss}>
            <X aria-hidden />
          </button>
        </div>
        <div className="pp-tour-copy" key={step.id} id="tour-content" role="tabpanel" aria-labelledby={"tour-tab-" + step.id} aria-live="polite">
          <TourMotionStage stepId={step.scene ?? step.id} english={english} commandKey={shortcutLabel(bindings, "commandPalette")} />
          {!(error && step.id === "samples") && <p className="pp-tour-summary">{english ? step.summaryEn : step.summaryZh}</p>}
          {!!step.tips.length && <ul className="pp-tour-tips">
            {step.tips.map((tip, idx) => {
              const keyText = tip.command ? shortcutLabel(bindings, tip.command) : english ? tip.keyEn : tip.keyZh;
              if (tip.command === "pan" && !keyText) return null;
              return <li key={idx}>
                {keyText && <kbd className="mono">{keyText}</kbd>}
                <span>{english ? tip.en : tip.zh}</span>
              </li>;
            })}
          </ul>}
          {step.id === "quick" &&
            <button type="button" className="secondary pp-tour-heart" disabled={busy} onClick={onHeart}>
              <Pencil size={13} aria-hidden />{english ? "Draw your first heart" : "画第一颗心"}
            </button>}
          {step.id === "samples" && <div className="pp-tour-choices">
            <button type="button" className="secondary pp-tour-continue" disabled={busy} onClick={() => openFox("tour")}>
              <Compass size={14} aria-hidden />
              {loading === "tour" ? (english ? "Opening…" : "正在打开…") : (english ? "Tour the editor" : "继续编辑器导览")}
            </button>
            <button type="button" className="secondary pp-tour-practice" disabled={busy} onClick={() => openFox("practice")}>
              <Palette size={14} aria-hidden />
              {loading === "practice" ? (english ? "Opening…" : "正在打开…") : (english ? "Recolor the fox" : "跟练换色")}
            </button>
          </div>}
          {error && step.id === "samples" &&
            <p role="alert">{english ? "Could not open the sample. Try again." : "示例未能打开，请重试。"}</p>}
        </div>
        <div className="pp-tour-foot">
          <div className="pp-tour-dots" role="tablist" aria-label={english ? "Tour steps" : "引导步骤"}>
            {steps.map((item, idx) => (
              <button key={item.id} id={"tour-tab-" + item.id} type="button" role="tab" disabled={busy} aria-selected={idx === index}
                tabIndex={idx === index ? 0 : -1} aria-controls="tour-content"
                aria-label={english ? item.titleEn : item.titleZh} data-tip={english ? item.titleEn : item.titleZh}
                className={`pp-tour-dot${idx === index ? " is-active" : ""}${idx < index ? " is-done" : ""}`}
                onClick={() => go(idx)} />
            ))}
          </div>
          <div className="pp-tour-actions">
            {index === 0 ? (
              <button type="button" className="pp-tour-skip" onClick={dismiss}>{english ? "Skip" : "跳过"}</button>
            ) : (
              <button type="button" className="secondary pp-tour-btn" disabled={busy} onClick={() => go(index - 1)}>
                <ArrowLeft size={13} aria-hidden />{english ? "Back" : "上一步"}
              </button>
            )}
            <button ref={nextRef} type="button" className="primary pp-tour-btn" disabled={busy} onClick={() => go(index + 1)}>
              {isLast ? <><Check size={13} aria-hidden />{english ? "Done" : "完成"}</>
                : <>{english ? "Next" : "下一步"}<ArrowRight size={13} aria-hidden /></>}
            </button>
          </div>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

export default OnboardingTour;

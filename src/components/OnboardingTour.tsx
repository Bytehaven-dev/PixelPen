import { recordDiagnostic } from "../core/diagnostics";
import type { Result } from "../core/errors";
import { memo, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, Check, FileImage, PaintBucket, Pencil, Sparkles, Undo2, X } from "lucide-react";
import { HEART_INK, HEART_ROWS, HEART_SIDE } from "../core/heartPractice";
import type { HeartProgress } from "../core/heartPractice";
import { computeSpotlightRect, computeTourPopoverPosition, FIRST_RUN, HOME_TOUR_STEPS, ONBOARDING_STEPS } from "../core/onboarding";
import type { TourRect, TourStep } from "../core/onboarding";
import type { Locale } from "../core/settings";
import { activeBindings, shortcutLabel } from "../shortcuts";
import type { Tool } from "../shortcuts";
import fox from "../../docs/samples/fox.png";
import "./foxPractice.css";

export type OnboardingTourProps = {
  home: boolean;
  firstRun?: boolean;
  locale: Locale;
  onComplete: () => void;
  onPractice: (signal: AbortSignal) => Promise<Result<void>>;
  onHeart: () => void;
};

type HeartControls = {
  progress: HeartProgress;
  tool: Tool;
  choose: (tool: keyof typeof HEART_INK) => void;
  undo?: () => void;
};

type PracticeProps = {
  practice: "scarf" | "play" | "export" | "heart";
  heart?: HeartControls;
  locale: Locale;
  onComplete: () => void;
  onExport: () => void;
};

const HeartReference = memo(function HeartReference({ filled, en }: { filled: boolean; en: boolean }) {
  return <svg className="pp-heart-reference" role="img" viewBox={`0 0 ${HEART_SIDE} ${HEART_SIDE}`} shapeRendering="crispEdges"
    aria-label={en ? "11 by 11 pixel heart reference" : "11×11 像素心形参考"}>
    {HEART_ROWS.map((row, y) => <g key={y}>
      {[...row].map((cell, x) => <rect key={x} x={x} y={y} width={1} height={1}
        fill={cell === "#" ? HEART_INK.pencil : cell === "+" && filled ? HEART_INK.fill : "#FFF2EB"} />)}
    </g>)}
    <path d={HEART_ROWS.map((_, i) => `M${i} 0v${HEART_SIDE}M0 ${i}h${HEART_SIDE}`).join("")}
      stroke={HEART_INK.pencil} strokeOpacity=".18" strokeWidth=".13" />
  </svg>;
});

function HeartPractice({ heart, locale, onComplete, onExport }: PracticeProps & { heart: HeartControls }) {
  const en = locale === "en-US";
  const { progress, tool, choose, undo } = heart;
  const ready = progress.state === "closed";
  const spill = progress.state === "spill";
  const done = progress.state === "filled" || progress.state === "custom";
  const filling = ready && tool === "fill";
  const step = done ? 3 : filling || spill ? 2 : 1;
  const exit = en ? "Exit practice and keep drawing" : "退出跟练，保留画稿";
  const hint = progress.state === "custom" ? (en ? "Canvas resized. Export when ready." : "画布尺寸已调整。画好后可导出。")
    : done ? (en ? "Export your heart as a PNG. Try 8× for sharing." : "导出一张 PNG，分享时可以试试 8×。")
    : spill ? (en ? "Color outside the heart? Undo, then click inside." : "颜色填到外面了？撤销后再点轮廓内。")
    : filling ? (en ? "Click inside with the bucket. Pick another color if you like." : "用油漆桶点轮廓内的空白格，也可以先换个颜色。")
    : ready ? (en ? "Outline closed. Switch to the bucket to fill it." : "轮廓闭合了，换油漆桶填色。")
    : progress.state === "open" ? (en ? "Follow the grid. Join the ends to keep the fill inside." : "照着小图逐格勾边，首尾相接，填色才不会漏出去。")
    : (en ? "Use the pencil to outline a heart, one square at a time." : "照着小图，用铅笔逐格画出心形轮廓。");
  return <section className="pp-practice-strip pp-heart-practice" data-step={done ? "export" : filling || spill ? "fill" : "outline"}
    aria-label={en ? "Draw your first heart" : "画第一颗心"}>
    <HeartReference en={en} filled={step !== 1} />
    <div className="pp-practice-guide" role="status" aria-atomic="true">
      <strong className="pp-tour-badge">{en ? "Practice" : "跟练"} {step} / 3</strong>
      <span>{hint}</span>
    </div>
    {done ? <button type="button" className="primary pp-tour-btn" onClick={onExport}>
      <FileImage size={14} aria-hidden />{en ? "Export PNG" : "导出 PNG"}
    </button> : spill && undo ? <button type="button" className="secondary pp-tour-btn" onClick={undo}>
      <Undo2 size={14} aria-hidden />{en ? "Undo" : "撤销"}
    </button> : filling || (!ready && tool !== "pencil") ? <button type="button" className="secondary pp-tour-btn" onClick={() => choose("pencil")}>
      <Pencil size={14} aria-hidden />{en ? "Pencil" : "用铅笔"}
    </button> : <button type="button" className="primary pp-tour-btn" disabled={!ready} onClick={() => choose("fill")}>
      <PaintBucket size={14} aria-hidden />{en ? "Use bucket" : "用油漆桶"}
    </button>}
    <button type="button" className="icon-button pp-tour-close" aria-label={exit} data-tip={exit} onClick={onComplete}>
      <X aria-hidden />
    </button>
  </section>;
}

// The practice strip stays outside the canvas. The real palette and timeline
// remain interactive, including keyboard navigation and their popovers.
function FoxPractice({ practice, locale, onComplete, onExport }: PracticeProps) {
  const en = locale === "en-US";
  const step = practice === "scarf" ? 1 : practice === "play" ? 2 : 3;
  const exit = en ? "Exit practice" : "退出跟练";
  useLayoutEffect(() => {
    if (practice !== "scarf") return;
    const colors = document.querySelector(".inspector-colors");
    if (!colors) return;
    // The picker above the skin menu can finish loading after the sample.
    const reveal = () => colors.querySelector<HTMLElement>(".palette-selectors")
      ?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    const observer = new ResizeObserver(reveal);
    observer.observe(colors);
    reveal();
    return () => observer.disconnect();
  }, [practice]);
  return <section className="pp-practice-strip pp-fox-practice" data-step={practice} aria-label={en ? "Forest Courier practice" : "林间邮差跟练"}>
    <div className="pp-practice-guide" role="status" aria-atomic="true">
      <strong className="pp-tour-badge">{en ? "Practice" : "跟练"} {step} / 3</strong>
      {practice === "scarf" ? <span>{en ? "Open Default skin in the palette and choose a scarf color." : "点调色板里的「默认皮肤」，选择围巾颜色。"}</span>
        : practice === "play" ? <span>{en ? "Press Play on the timeline to preview the animation." : "点时间轴的「播放」预览动画。"}</span>
        : <span>{en ? "Pick a frame and an export folder." : "选好一帧，再选导出目录。"}</span>}
    </div>
    {practice === "export" && <button className="primary pp-tour-btn" type="button" onClick={onExport}>
      <FileImage size={14} aria-hidden />{en ? "Export current frame as PNG" : "导出当前帧 PNG"}
    </button>}
    <button type="button" className="icon-button pp-tour-close" aria-label={exit} data-tip={exit} onClick={onComplete}>
      <X aria-hidden />
    </button>
  </section>;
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
  if (!("practice" in props)) return <TourDialog {...props} />;
  return props.heart ? <HeartPractice {...props} heart={props.heart} /> : <FoxPractice {...props} />;
}

function TourDialog({ home, firstRun, locale, onComplete, onPractice, onHeart }: OnboardingTourProps) {
  const english = locale === "en-US";
  const [steps, setSteps] = useState<readonly TourStep[]>([]);
  const [selected, setSelected] = useState("");
  const [targetRect, setTargetRect] = useState<TourRect | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const attempt = useRef<AbortController | null>(null);
  const layer = useRef<HTMLDialogElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const index = Math.max(0, steps.findIndex(item => item.id === selected));
  const step = firstRun ? FIRST_RUN : steps[index];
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
      attempt.current?.abort();
      dialog.close();
      if (scroller) scroller.scrollTop = originalScroll;
      if (document.activeElement === document.body) {
        document.querySelector<HTMLElement>(".project-home-action.primary, .doc-tab.current .doc-name")?.focus({ preventScroll: true });
      }
    };
  }, [ready]);

  useLayoutEffect(() => {
    if (firstRun) return;
    // A Suspense reveal can change the size of a mounted node without adding
    // children. Recheck the actual target when layout is ready, even on a cold start.
    let observed: Element | null = null;
    const refresh = () => {
      const target = home ? document.querySelector(".project-home-action.primary") : null;
      if (target !== observed) {
        if (observed) geometry.unobserve(observed);
        if (target) geometry.observe(target);
        observed = target;
      }
      const next = (home ? HOME_TOUR_STEPS : ONBOARDING_STEPS).filter(item => !item.selector || spotlight(item));
      setSteps(old => old.length === next.length && old.every((item, i) => item === next[i]) ? old : next);
    };
    const geometry = new ResizeObserver(refresh);
    refresh();
    // Home and Timeline load independently. A resize can also replace the menu bar with its compact button.
    const observer = new MutationObserver(refresh);
    observer.observe(document.getElementById("root")!, { childList: true, subtree: true, attributes: true,
      attributeFilter: ["disabled", "data-collapsed", "hidden"] });
    // The theme may become visible after the lazily loaded home screen mounts.
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("resize", refresh);
    return () => {
      observer.disconnect();
      geometry.disconnect();
      window.removeEventListener("resize", refresh);
    };
  }, [home, firstRun]);

  useLayoutEffect(() => {
    if (!step) return;
    const card = cardRef.current!;
    const dialog = layer.current!;
    if (!card.contains(document.activeElement)) nextRef.current?.focus({ preventScroll: true });
    const measure = () => {
      const rect = spotlight(step, true);
      const room = rect && availableSpace(rect);
      const side = room && room.width >= 352 && (room.height < 230 || step.placement === "right" || step.placement === "left");
      const compactPractice = (step.id === "samples" || step.id === "quick") && !!room && !side && room.height < 230;
      card.toggleAttribute("data-compact-practice", compactPractice);
      card.style.maxWidth = room && side ? room.width + "px" : "";
      card.style.maxHeight = room && !side ? Math.max(compactPractice ? 128 : 170, room.height) + "px" : "";
      const pos = computeTourPopoverPosition(rect, card.offsetWidth, card.offsetHeight, innerWidth, innerHeight, step.placement);
      card.style.left = pos.left + "px";
      card.style.top = pos.top + "px";
      setTargetRect(rect);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(card);
    const target = step.selector && document.querySelector(step.selector);
    if (target) observer.observe(target);
    observer.observe(dialog);
    return () => observer.disconnect();
  }, [step]);

  function go(to: number) {
    if (busy) return;
    if (!steps.length) return;
    if (to >= steps.length) { onComplete(); return; }
    if (to >= 0) setSelected(steps[to].id);
  }

  function dismiss() {
    attempt.current?.abort();
    onComplete();
  }

  function keyDown(event: KeyboardEvent<HTMLDialogElement>) {
    event.stopPropagation();
    if (event.key === "Tab") {
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
      if (!buttons.length) return;
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
      event.preventDefault();
      buttons[(i + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
    } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const to = index + (event.key === "ArrowRight" ? 1 : -1);
      if (document.activeElement?.matches(".pp-tour-dot")) {
        event.currentTarget.querySelectorAll<HTMLButtonElement>(".pp-tour-dot")[to]?.focus();
      }
      go(to);
    }
    // Enter and Space keep native button activation, including Skip, Back and the step dots.
  }

  async function practice() {
    if (attempt.current) return;
    const controller = new AbortController();
    attempt.current = controller;
    layer.current?.querySelector<HTMLButtonElement>(".pp-tour-close")?.focus();
    setBusy(true);
    setError(false);
    try {
      const result = await onPractice(controller.signal);
      if (result.ok) return;
    } catch (cause) {
      if (!controller.signal.aborted) recordDiagnostic("practice.load", cause);
    }
    if (!controller.signal.aborted) {
      attempt.current = null;
      setError(true);
      setBusy(false);
    }
  }

  if (!step) return null;
  const bindings = activeBindings();
  const title = <h3 className="pp-tour-title" id="tour-title" aria-live="polite">{english ? step.titleEn : step.titleZh}</h3>;
  return createPortal(
    <dialog ref={layer} className="pp-tour-layer" aria-modal="true" aria-labelledby="tour-title"
      onCancel={event => { event.preventDefault(); dismiss(); }} onKeyDown={keyDown}>
      {targetRect ? (
        <div className="pp-tour-spotlight" aria-hidden="true"
          style={{ left: targetRect.x, top: targetRect.y, width: targetRect.width, height: targetRect.height,
            borderRadius: step?.spotlightRadius ?? 12 }} />
      ) : <div className="pp-tour-scrim" aria-hidden="true" />}
      <div ref={cardRef} className={"pp-tour-card" + (!step.selector ? " is-hero" : "")} data-step={step.id}>
        <div className="pp-tour-head">
          {firstRun ? <span className="pp-tour-badge"><Sparkles size={12} aria-hidden />{english ? "Three-step practice" : "三步跟练"}</span>
            : <>{title}<span className="pp-tour-counter mono">{index + 1} / {steps.length}</span></>}
          <button type="button" className="icon-button pp-tour-close" aria-label={english ? "Skip tour" : "跳过引导"}
            data-tip={english ? "Skip tour (Esc)" : "跳过引导 (Esc)"} onClick={dismiss}>
            <X aria-hidden />
          </button>
        </div>
        <div className="pp-tour-copy" key={step.id} aria-live="polite">
          {firstRun && <><img src={fox} width={64} height={64} alt="" />{title}</>}
          <p className="pp-tour-summary">{english ? step.summaryEn : step.summaryZh}</p>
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
          {(firstRun || step.id === "quick") &&
            <button type="button" className="secondary pp-tour-heart" disabled={busy} onClick={onHeart}>
              <Pencil size={14} aria-hidden />{english ? "Draw your first heart" : "画第一颗心"}
            </button>}
          {step.id === "samples" &&
            <button type="button" className="secondary pp-tour-practice" disabled={busy} onClick={() => void practice()}>
              {busy ? (english ? "Opening…" : "正在打开…") : (english ? "Start practice" : "开始跟练")}
            </button>}
          {error && (firstRun || step.id === "samples") &&
            <p role="alert">{english ? "Could not open the sample. Try again." : "示例未能打开，请重试。"}</p>}
        </div>
        <div className="pp-tour-foot">
          {!firstRun && <div className="pp-tour-dots" role="tablist" aria-label={english ? "Tour steps" : "引导步骤"}>
            {steps.map((item, idx) => (
              <button key={item.id} type="button" role="tab" disabled={busy} aria-selected={idx === index}
                aria-label={english ? item.titleEn : item.titleZh} data-tip={english ? item.titleEn : item.titleZh}
                className={`pp-tour-dot${idx === index ? " is-active" : ""}${idx < index ? " is-done" : ""}`}
                onClick={() => go(idx)} />
            ))}
          </div>}
          <div className="pp-tour-actions">
            {index === 0 ? (
              <button type="button" className="pp-tour-skip" onClick={dismiss}>{english ? "Skip" : "跳过"}</button>
            ) : (
              <button type="button" className="secondary pp-tour-btn" disabled={busy} onClick={() => go(index - 1)}>
                <ArrowLeft size={13} aria-hidden />{english ? "Back" : "上一步"}
              </button>
            )}
            {firstRun ? <button ref={nextRef} type="button" className="primary pp-tour-btn pp-tour-practice" disabled={busy} onClick={() => void practice()}>
              {busy ? (english ? "Opening…" : "正在打开…") : (english ? "Practice with Forest Courier" : "用「林间邮差」跟练")}
              <ArrowRight size={13} aria-hidden />
            </button> : <button ref={nextRef} type="button" className="primary pp-tour-btn" disabled={busy} onClick={() => go(index + 1)}>
              {isLast ? <><Check size={13} aria-hidden />{english ? "Done" : "完成"}</>
                : <>{english ? "Next" : "下一步"}<ArrowRight size={13} aria-hidden /></>}
            </button>}
          </div>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

export default OnboardingTour;

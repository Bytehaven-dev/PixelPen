import { useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, Check, Sparkles, X } from "lucide-react";
import { computeSpotlightRect, computeTourPopoverPosition, HOME_TOUR_STEPS, ONBOARDING_STEPS } from "../core/onboarding";
import type { TourRect, TourStep } from "../core/onboarding";
import type { Locale } from "../core/settings";

export type OnboardingTourProps = {
  home: boolean;
  locale: Locale;
  onComplete: () => void;
  onPractice: (signal: AbortSignal) => Promise<void>;
};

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

export function OnboardingTour({ home, locale, onComplete, onPractice }: OnboardingTourProps) {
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
      attempt.current?.abort();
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
  }, [home]);

  useLayoutEffect(() => {
    if (!step) return;
    const card = cardRef.current!;
    const dialog = layer.current!;
    if (!card.contains(document.activeElement)) nextRef.current?.focus({ preventScroll: true });
    const measure = () => {
      const rect = spotlight(step, true);
      const room = rect && availableSpace(rect);
      const side = room && room.width >= 352 && (room.height < 230 || step.placement === "right" || step.placement === "left");
      const compactPractice = step.id === "samples" && !!room && !side && room.height < 230;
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
      await onPractice(controller.signal);
    } catch {
      if (!controller.signal.aborted) {
        attempt.current = null;
        setError(true);
        setBusy(false);
      }
    }
  }

  if (!step) return null;
  return createPortal(
    <dialog ref={layer} className="pp-tour-layer" aria-modal="true" aria-labelledby="tour-title"
      onCancel={event => { event.preventDefault(); onComplete(); }} onKeyDown={keyDown}>
      {targetRect ? (
        <div className="pp-tour-spotlight" aria-hidden="true"
          style={{ left: targetRect.x, top: targetRect.y, width: targetRect.width, height: targetRect.height,
            borderRadius: step?.spotlightRadius ?? 12 }} />
      ) : <div className="pp-tour-scrim" aria-hidden="true" />}
      <div ref={cardRef} className={"pp-tour-card" + (!step.selector ? " is-hero" : "")} data-step={step.id}>
        <div className="pp-tour-head">
          <span className="pp-tour-badge"><Sparkles size={12} aria-hidden />{english ? step.badgeEn : step.badgeZh}</span>
          <span className="pp-tour-counter mono">{index + 1} / {steps.length}</span>
          <button type="button" className="icon-button pp-tour-close" aria-label={english ? "Skip tour" : "跳过引导"}
            data-tip={english ? "Skip tour (Esc)" : "跳过引导 (Esc)"} onClick={onComplete}>
            <X aria-hidden />
          </button>
        </div>
        <div className="pp-tour-copy" key={step.id} aria-live="polite">
          <h3 className="pp-tour-title" id="tour-title">{english ? step.titleEn : step.titleZh}</h3>
          <p className="pp-tour-summary">{english ? step.summaryEn : step.summaryZh}</p>
          {!!step.tips.length && <ul className="pp-tour-tips">
            {step.tips.map((tip, idx) => {
              const keyText = english ? tip.keyEn : tip.keyZh;
              return <li key={idx}>
                {keyText && <kbd className="mono">{keyText}</kbd>}
                <span>{english ? tip.en : tip.zh}</span>
              </li>;
            })}
          </ul>}
          {step.id === "samples" && <>
            <button type="button" className="secondary pp-tour-practice" disabled={busy} onClick={() => void practice()}>
              {busy ? (english ? "Opening…" : "正在打开…") : (english ? "Practice with Forest Courier" : "用「林间邮差」跟练")}
            </button>
            {error && <p role="alert">{english ? "Could not open the sample. Try again." : "示例未能打开，请重试。"}</p>}
          </>}
        </div>
        <div className="pp-tour-foot">
          <div className="pp-tour-dots" role="tablist" aria-label={english ? "Tour steps" : "引导步骤"}>
            {steps.map((item, idx) => (
              <button key={item.id} type="button" role="tab" disabled={busy} aria-selected={idx === index}
                aria-label={english ? item.titleEn : item.titleZh} data-tip={english ? item.titleEn : item.titleZh}
                className={`pp-tour-dot${idx === index ? " is-active" : ""}${idx < index ? " is-done" : ""}`}
                onClick={() => go(idx)} />
            ))}
          </div>
          <div className="pp-tour-actions">
            {index === 0 ? (
              <button type="button" className="pp-tour-skip" onClick={onComplete}>{english ? "Skip" : "跳过"}</button>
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

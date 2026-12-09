import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, Check, Sparkles, X } from "lucide-react";
import { computeTourPopoverPosition, ONBOARDING_STEPS } from "../core/onboarding";
import type { TourRect } from "../core/onboarding";
import type { Locale } from "../core/settings";

export type OnboardingTourProps = {
  open: boolean;
  locale: Locale;
  onComplete: () => void;
};

const PAD = 6;

export function OnboardingTour({ open, locale, onComplete }: OnboardingTourProps) {
  const english = locale === "en-US";
  const [stepIndex, setStepIndex] = useState(0);
  const [targetRect, setTargetRect] = useState<TourRect | null>(null);
  const [cardPos, setCardPos] = useState({ left: 0, top: 0 });
  const cardRef = useRef<HTMLDivElement>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  useEffect(() => {
    if (open) setStepIndex(0);
  }, [open]);

  const step = ONBOARDING_STEPS[Math.min(stepIndex, ONBOARDING_STEPS.length - 1)];
  const total = ONBOARDING_STEPS.length;
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === total - 1;

  const measure = useCallback(() => {
    if (!open) return;
    let nextRect: TourRect | null = null;
    if (step.selector) {
      const el = document.querySelector<HTMLElement>(step.selector);
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          nextRect = {
            x: Math.max(4, Math.round(r.left - PAD)),
            y: Math.max(4, Math.round(r.top - PAD)),
            width: Math.min(window.innerWidth - 8, Math.round(r.width + PAD * 2)),
            height: Math.min(window.innerHeight - 8, Math.round(r.height + PAD * 2)),
          };
        }
      }
    }
    setTargetRect(nextRect);
    const cardW = cardRef.current?.offsetWidth || 384;
    const cardH = cardRef.current?.offsetHeight || 280;
    const pos = computeTourPopoverPosition(
      nextRect,
      cardW,
      cardH,
      window.innerWidth,
      window.innerHeight,
      step.placement,
    );
    setCardPos({ left: pos.left, top: pos.top });
  }, [open, step]);

  useLayoutEffect(() => {
    if (!open) return;
    measure();
    const raf = requestAnimationFrame(measure);
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", measure);
    };
  }, [open, measure, stepIndex]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCompleteRef.current();
      } else if (event.key === "ArrowRight" || event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        if (stepIndex >= total - 1) onCompleteRef.current();
        else setStepIndex((i) => Math.min(total - 1, i + 1));
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        setStepIndex((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, stepIndex, total]);

  if (!open) return null;

  return createPortal(
    <div
      className="pp-tour-layer"
      role="dialog"
      aria-modal="true"
      aria-label={english ? step.titleEn : step.titleZh}
    >
      {targetRect ? (
        <div
          className="pp-tour-spotlight"
          aria-hidden="true"
          style={{
            left: targetRect.x,
            top: targetRect.y,
            width: targetRect.width,
            height: targetRect.height,
          }}
        />
      ) : (
        <div className="pp-tour-scrim" aria-hidden="true" />
      )}

      <div
        ref={cardRef}
        className={`pp-tour-card${!targetRect ? " is-hero" : ""}`}
        style={{ left: cardPos.left, top: cardPos.top }}
      >
        <div className="pp-tour-head">
          <span className="pp-tour-badge">
            <Sparkles size={12} aria-hidden="true" />
            {english ? step.badgeEn : step.badgeZh}
          </span>
          <span className="pp-tour-counter mono">
            {stepIndex + 1} / {total}
          </span>
          <button
            type="button"
            className="icon-button pp-tour-close"
            aria-label={english ? "Skip tour" : "跳过引导"}
            data-tip={english ? "Skip tour (Esc)" : "跳过引导 (Esc)"}
            onClick={onComplete}
          >
            <X aria-hidden="true" />
          </button>
        </div>

        <h3 className="pp-tour-title">{english ? step.titleEn : step.titleZh}</h3>
        <p className="pp-tour-summary">{english ? step.summaryEn : step.summaryZh}</p>

        <ul className="pp-tour-tips">
          {step.tips.map((tip, idx) => {
            const keyText = english ? tip.keyEn : tip.keyZh;
            return (
              <li key={idx}>
                {keyText && <kbd className="mono">{keyText}</kbd>}
                <span>{english ? tip.en : tip.zh}</span>
              </li>
            );
          })}
        </ul>

        <div className="pp-tour-foot">
          <div className="pp-tour-dots" role="tablist" aria-label={english ? "Tour steps" : "引导步骤"}>
            {ONBOARDING_STEPS.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={idx === stepIndex}
                aria-label={english ? item.titleEn : item.titleZh}
                data-tip={english ? item.titleEn : item.titleZh}
                className={`pp-tour-dot${idx === stepIndex ? " is-active" : ""}${idx < stepIndex ? " is-done" : ""}`}
                onClick={() => setStepIndex(idx)}
              />
            ))}
          </div>

          <div className="pp-tour-actions">
            {isFirst ? (
              <button type="button" className="pp-tour-skip" onClick={onComplete}>
                {english ? "Skip" : "跳过"}
              </button>
            ) : (
              <button
                type="button"
                className="secondary pp-tour-btn"
                onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
              >
                <ArrowLeft size={13} aria-hidden="true" />
                {english ? "Back" : "上一步"}
              </button>
            )}
            <button
              type="button"
              className="primary pp-tour-btn"
              onClick={() => {
                if (isLast) onComplete();
                else setStepIndex((i) => Math.min(total - 1, i + 1));
              }}
            >
              {isLast ? (
                <>
                  <Check size={13} aria-hidden="true" />
                  {english ? "Start creating" : "开始创作"}
                </>
              ) : (
                <>
                  {english ? "Next" : "下一步"}
                  <ArrowRight size={13} aria-hidden="true" />
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default OnboardingTour;

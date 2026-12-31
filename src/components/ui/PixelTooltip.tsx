import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { finishPanelEntrance } from "./anchoredPanel";
import { computeTooltipPlacement, splitTooltipContent } from "../../core/uiControlMath";
import type { TooltipSide } from "../../core/uiControlMath";
import "./controls.css";

type ActiveTip = {
  target: HTMLElement;
  text: string;
  keys?: string;
  preferred: TooltipSide;
  portalHost: HTMLElement;
};

const OPEN_DELAY_MS = 320;
const WARM_WINDOW_MS = 450;

/**
 * Global delegated tooltip host for elements with `data-tip`.
 * Warm-group gliding drops hover delay to 0ms when sweeping across adjacent toolbar buttons.
 */
export function PixelTooltipHost() {
  const [tip, setTip] = useState<ActiveTip | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; side: TooltipSide; ready: boolean }>({
    left: 0,
    top: 0,
    side: "bottom",
    ready: false,
  });
  const tipRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const lastClosedAtRef = useRef(0);
  const activeTargetRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const modalSelector = CSS.supports("selector(dialog:modal)") ? "dialog:modal"
      : "dialog.dialog[open], dialog[open][aria-modal=true]";
    const clearTimer = () => {
      if (openTimerRef.current !== null) {
        window.clearTimeout(openTimerRef.current);
        openTimerRef.current = null;
      }
    };

    const hide = (recordWarm = true) => {
      clearTimer();
      if (activeTargetRef.current) {
        changes.disconnect();
        activeTargetRef.current = null;
        if (recordWarm) lastClosedAtRef.current = performance.now();
        setTip(null);
      }
    };

    const resolveTarget = (node: EventTarget | null): HTMLElement | null => {
      if (!(node instanceof Element)) return null;
      const el = node.closest<HTMLElement>("[data-tip]");
      if (!el || !el.dataset.tip?.trim()) return null;
      return el;
    };

    // Read after the hover delay, then follow only the visible target. Agent
    // brush names and counts can change without a new pointer or focus event.
    const refresh = () => {
      const el = activeTargetRef.current;
      if (!el) return;
      const raw = el.dataset.tip?.trim();
      if (!raw || !el.isConnected) return hide(false);
      const explicitKeys = el.dataset.tipKeys?.trim();
      const parsed = explicitKeys ? { text: raw, keys: explicitKeys } : splitTooltipContent(raw);
      const controlsDock = el.closest<HTMLElement>(".controls")?.dataset.dock;
      const dockTipSide: TooltipSide | undefined = controlsDock === "top" ? "bottom"
        : controlsDock === "left" ? "right"
          : controlsDock === "right" ? "left"
            : controlsDock === "bottom" ? "top"
              : undefined;
      const preferred = (el.dataset.tipSide as TooltipSide | undefined)
        ?? dockTipSide
        ?? (el.closest(".rail") ? "right" : el.closest(".status") ? "top" : "bottom");
      // Only a modal needs a portal in the top layer. A non-modal library's
      // backdrop filter would make fixed coordinates relative to the library.
      const portalHost = el.closest<HTMLElement>(modalSelector) ?? document.body;
      setTip({ target: el, text: parsed.text, keys: parsed.keys, preferred, portalHost });
    };
    const changes = new MutationObserver(refresh);

    const scheduleShow = (el: HTMLElement, immediate = false) => {
      if (activeTargetRef.current === el) return;
      clearTimer();
      const showNow = () => {
        openTimerRef.current = null;
        changes.disconnect();
        // Keep an already visible bubble ready when moving between adjacent controls.
        if (!tipRef.current) setCoords((prev) => ({ ...prev, ready: false }));
        activeTargetRef.current = el;
        changes.observe(el, { attributeFilter: ["data-tip", "data-tip-keys", "data-tip-side"] });
        refresh();
      };

      const warm = activeTargetRef.current !== null || performance.now() - lastClosedAtRef.current < WARM_WINDOW_MS;
      if (immediate || warm) {
        showNow();
      } else {
        openTimerRef.current = window.setTimeout(showNow, OPEN_DELAY_MS);
      }
    };

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const el = resolveTarget(event.target);
      if (!el) {
        hide(true);
        return;
      }
      scheduleShow(el);
    };

    const onPointerOut = (event: PointerEvent) => {
      const next = resolveTarget(event.relatedTarget);
      if (!next) hide(true);
    };

    const onFocusIn = (event: FocusEvent) => {
      const el = resolveTarget(event.target);
      if (!el) return;
      if (el.matches(":focus-visible")) scheduleShow(el, true);
    };

    const onDismiss = () => hide(false);

    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onDismiss, true);
    document.addEventListener("pointerdown", onDismiss, true);
    document.addEventListener("keydown", onDismiss, true);
    window.addEventListener("blur", onDismiss);
    window.addEventListener("scroll", onDismiss, true);

    return () => {
      clearTimer();
      changes.disconnect();
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onDismiss, true);
      document.removeEventListener("pointerdown", onDismiss, true);
      document.removeEventListener("keydown", onDismiss, true);
      window.removeEventListener("blur", onDismiss);
      window.removeEventListener("scroll", onDismiss, true);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tip || !tipRef.current || !document.contains(tip.target)) return;
    if (tip.portalHost !== document.body) finishPanelEntrance(tip.portalHost, "pp-dialog-in");
    const tooltip = tipRef.current;
    const rail = tip.target.closest(".rail");
    const place = () => {
      const anchor = tip.target.getBoundingClientRect();
      // Clear both tool columns and the overlapping swatches, keeping the trigger's vertical center.
      const bounds = rail?.getBoundingClientRect() ?? anchor;
      const placed = computeTooltipPlacement(
        { left: bounds.left, top: anchor.top, width: bounds.width, height: anchor.height },
        { width: tooltip.offsetWidth, height: tooltip.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
        tip.preferred,
      );
      setCoords(prev => prev.ready && prev.left === placed.left && prev.top === placed.top && prev.side === placed.side
        ? prev : { ...placed, ready: true });
    };
    place();
    if (!rail) return;
    // The rail can cross its compact breakpoint after the window resize event.
    const observer = new ResizeObserver(place);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [tip]);

  if (!tip) return null;

  return createPortal(
    <div
      ref={tipRef}
      role="tooltip"
      className={`pp-tooltip pp-tooltip-${coords.side}${coords.ready ? " is-ready" : ""}`}
      style={{ left: coords.left, top: coords.top }}
    >
      <span className="pp-tooltip-text">{tip.text}</span>
      {tip.keys && <kbd className="pp-tooltip-kbd mono">{tip.keys}</kbd>}
    </div>,
    tip.portalHost,
  );
}

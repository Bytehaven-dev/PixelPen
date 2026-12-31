import { computeThemeTransitionRadius } from "./uiControlMath";
import { recordDiagnostic } from "./diagnostics";

export type ThemeOrigin = { x: number; y: number };

type ViewTransitionLike = {
  ready: Promise<void>;
  finished: Promise<void>;
  skipTransition?: () => void;
};

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void | Promise<void>) => ViewTransitionLike;
};

let stopThemeMotion: (() => void) | null = null;

/** Returns the visual center point of an element for circular theme reveal choreography. */
export function resolveElementCenter(element: HTMLElement | null | undefined): ThemeOrigin | undefined {
  if (!element) return undefined;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return undefined;
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function resolveDefaultOrigin(): ThemeOrigin {
  const toggleBtn = document.querySelector<HTMLElement>(".theme-toggle-btn");
  const buttonCenter = resolveElementCenter(toggleBtn);
  if (buttonCenter) return buttonCenter;
  return { x: Math.max(0, window.innerWidth - 130), y: 20 };
}

/**
 * Transitions between Dark and Light themes using a View Transitions circular
 * ripple radiating from the trigger point, with a clean CSS cross-fade fallback and full
 * `prefers-reduced-motion` support.
 */
export function runThemeTransition(
  commit: () => void,
  nextTheme: "dark" | "light",
  origin?: ThemeOrigin,
): void {
  const applyDomTheme = () => {
    document.documentElement.dataset.theme = nextTheme;
    document.documentElement.style.colorScheme = nextTheme;
  };

  stopThemeMotion?.();
  const reduce = typeof window === "undefined" ? undefined : window.matchMedia?.("(prefers-reduced-motion: reduce)");
  if (typeof document === "undefined" || typeof window === "undefined" || reduce?.matches) {
    commit();
    if (typeof document !== "undefined") applyDomTheme();
    return;
  }

  const doc = document as DocumentWithViewTransition;
  const root = document.documentElement;
  let transition: ViewTransitionLike | undefined;
  let reveal: Animation | undefined;
  let fadeTimer: number | undefined;

  function cleanup() {
    // A skipped transition can finish after the next capture has started.
    if (stopThemeMotion !== stop) return;
    stopThemeMotion = null;
    reduce?.removeEventListener("change", stop);
    window.removeEventListener("pointerdown", stop, true);
    window.removeEventListener("keydown", stop, true);
    window.removeEventListener("resize", stop);
    window.clearTimeout(fadeTimer);
    root.classList.remove("is-theme-capturing", "is-theme-revealing", "is-theme-fading");
  }
  function stop() {
    cleanup();
    reveal?.cancel();
    try { transition?.skipTransition?.(); }
    catch (error) { recordDiagnostic("theme.skip", error, null); }
  }
  stopThemeMotion = stop;
  reduce?.addEventListener("change", stop);

  if (typeof doc.startViewTransition === "function") {
    const pt = origin ?? resolveDefaultOrigin();
    const x = Math.round(Math.max(0, Math.min(pt.x, window.innerWidth)));
    const y = Math.round(Math.max(0, Math.min(pt.y, window.innerHeight)));
    const { innerWidth: width, innerHeight: height } = window;
    const radius = computeThemeTransitionRadius(x, y, width, height);
    // Cut a growing circular hole in the old snapshot. Capturing the new root
    // would also make all of its controls inert until the transition finishes.
    const outsideCircle = (r: number) =>
      `path(evenodd, "M0 0H${width}V${height}H0Z M${x - r} ${y} a${r} ${r} 0 1 1 ${2 * r} 0 a${r} ${r} 0 1 1 ${-2 * r} 0Z")`;

    root.classList.add("is-theme-capturing");
    try {
      transition = doc.startViewTransition(() => {
        commit();
        applyDomTheme();
        if (stopThemeMotion === stop) root.classList.add("is-theme-revealing");
      });
    } catch (error) {
      recordDiagnostic("theme.start", error, null);
      cleanup();
      commit();
      applyDomTheme();
      return;
    }

    void transition.ready
      .then(() => {
        if (stopThemeMotion !== stop) return;
        if (reduce?.matches) return stop();
        root.classList.remove("is-theme-capturing");
        window.addEventListener("pointerdown", stop, true);
        window.addEventListener("keydown", stop, true);
        window.addEventListener("resize", stop);
        reveal = root.animate(
          {
            clipPath: [outsideCircle(0), outsideCircle(radius)],
          },
          {
            duration: 460,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            pseudoElement: "::view-transition-old(root)",
          },
        );
      })
      .catch(error => {
        // A superseded transition normally rejects ready with AbortError.
        if (error?.name !== "AbortError") recordDiagnostic("theme.animate", error, null);
        cleanup();
      });

    void transition.finished
      .catch(error => {
        if (error?.name !== "AbortError") recordDiagnostic("theme.finish", error, null);
      })
      .finally(cleanup);
    return;
  }

  // Graceful CSS cross-fade fallback for engines without View Transitions API
  root.classList.add("is-theme-fading");
  commit();
  applyDomTheme();
  fadeTimer = window.setTimeout(cleanup, 300);
}

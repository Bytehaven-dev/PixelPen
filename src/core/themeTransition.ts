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

let activeTransition: ViewTransitionLike | null = null;
let fadeCleanupTimer: number | null = null;

/** Returns the visual center point of an element for circular theme reveal choreography. */
export function resolveElementCenter(element: HTMLElement | null | undefined): ThemeOrigin | undefined {
  if (!element) return undefined;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return undefined;
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function resolveDefaultOrigin(): ThemeOrigin {
  const toggleBtn = document.querySelector<HTMLElement>(".theme-toggle-btn");
  const buttonCenter = resolveElementCenter(toggleBtn);
  if (buttonCenter) return buttonCenter;
  return { x: Math.max(0, window.innerWidth - 130), y: 20 };
}

/**
 * Transitions between Dark and Light themes using a GPU-composited View Transitions circular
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

  if (typeof document === "undefined" || typeof window === "undefined" || prefersReducedMotion()) {
    commit();
    if (typeof document !== "undefined") applyDomTheme();
    return;
  }

  const doc = document as DocumentWithViewTransition;
  const root = document.documentElement;

  if (typeof doc.startViewTransition === "function") {
    if (activeTransition) {
      try { activeTransition.skipTransition?.(); }
      catch (error) { recordDiagnostic("theme.skip", error, null); }
      activeTransition = null;
    }

    const pt = origin ?? resolveDefaultOrigin();
    const x = Math.round(Math.max(0, Math.min(pt.x, window.innerWidth)));
    const y = Math.round(Math.max(0, Math.min(pt.y, window.innerHeight)));
    const radius = computeThemeTransitionRadius(x, y, window.innerWidth, window.innerHeight);

    root.classList.add("is-theme-capturing");
    let transition: ViewTransitionLike;
    try {
      transition = doc.startViewTransition(() => {
        commit();
        applyDomTheme();
      });
    } catch (error) {
      recordDiagnostic("theme.start", error, null);
      root.classList.remove("is-theme-capturing");
      commit();
      applyDomTheme();
      return;
    }

    activeTransition = transition;

    void transition.ready
      .then(() => {
        root.classList.remove("is-theme-capturing");
        if (activeTransition !== transition) return;
        root.animate(
          {
            clipPath: [
              `circle(0px at ${x}px ${y}px)`,
              `circle(${radius}px at ${x}px ${y}px)`,
            ],
          },
          {
            duration: 460,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            pseudoElement: "::view-transition-new(root)",
          },
        );
      })
      .catch(error => {
        // A superseded transition normally rejects ready with AbortError.
        if (error?.name !== "AbortError") recordDiagnostic("theme.animate", error, null);
        root.classList.remove("is-theme-capturing");
      });

    void transition.finished
      .catch(error => {
        if (error?.name !== "AbortError") recordDiagnostic("theme.finish", error, null);
      })
      .finally(() => {
        root.classList.remove("is-theme-capturing");
        if (activeTransition === transition) activeTransition = null;
      });
    return;
  }

  // Graceful CSS cross-fade fallback for engines without View Transitions API
  if (fadeCleanupTimer !== null) {
    window.clearTimeout(fadeCleanupTimer);
    fadeCleanupTimer = null;
  }
  root.classList.add("is-theme-fading");
  commit();
  applyDomTheme();
  fadeCleanupTimer = window.setTimeout(() => {
    root.classList.remove("is-theme-fading");
    fadeCleanupTimer = null;
  }, 300);
}

import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { computeSplashDockTransform } from "../core/splashMath";
import type { SplashDockTransform } from "../core/splashMath";
import { label } from "../ui";

export type StartupSplashProps = {
  version: string;
  ready: boolean;
  onFinish: () => void;
};

type SplashPhase = "boot" | "lunge" | "dock" | "handoff";

/** Laid out at 144px natively (max lunge ~138px) so the GPU layer never upscales above 1.0x. */
const LOGO_BASE_SIZE = 144;

function measureTitlebarLogo(): SplashDockTransform {
  const el = document.querySelector<HTMLElement>(".titlebar-brand img");
  const rect = el?.getBoundingClientRect();
  const target = rect && rect.width > 0 && rect.height > 0
    ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
    : null;
  return computeSplashDockTransform(window.innerWidth, window.innerHeight, target, LOGO_BASE_SIZE);
}

// The titlebar outlives the splash. Stop its landing effect as soon as the user interacts.
function playTitlebarLanding(motion: MediaQueryList) {
  const bar = document.querySelector<HTMLElement>(".titlebar");
  if (!bar) return;
  const brand = bar.querySelector<HTMLElement>(".titlebar-brand");
  const img = brand?.querySelector("img");
  if (img) {
    const rect = img.getBoundingClientRect();
    const waveX = Math.round(rect.left + rect.width / 2 - bar.getBoundingClientRect().left);
    bar.style.setProperty("--wave-x", `${waveX}px`);
  }
  brand?.classList.add("is-splash-landed");
  bar.classList.add("is-splash-wave");

  const events = new AbortController();
  const options = { capture: true, signal: events.signal };
  const landed = window.setTimeout(() => brand?.classList.remove("is-splash-landed"), 520);
  const wave = window.setTimeout(stop, 1150);
  function stop() {
    events.abort();
    clearTimeout(landed);
    clearTimeout(wave);
    brand?.classList.remove("is-splash-landed");
    bar?.classList.remove("is-splash-wave");
    bar?.style.removeProperty("--wave-x");
  }
  window.addEventListener("pointerdown", stop, options);
  window.addEventListener("click", stop, options);
  window.addEventListener("keydown", stop, options);
  window.addEventListener("resize", stop, options);
  motion.addEventListener("change", stop, options);
}

export function StartupSplash({ version, ready, onFinish }: StartupSplashProps) {
  const [phase, setPhase] = useState<SplashPhase | null>("boot");
  const [dock, setDock] = useState<SplashDockTransform>({ dx: 0, dy: 0, scale: 0.5 });
  const finishedRef = useRef(false);
  const homePress = useRef<number | null>(null);
  const timersRef = useRef<number[]>([]);
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;

  const clearTimers = () => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [];
  };

  const cleanupDocClass = () => {
    document.documentElement.classList.remove("is-splash-docking");
  };

  const completeNow = () => {
    if (finishedRef.current || homePress.current !== null) return;
    finishedRef.current = true;
    clearTimers();
    cleanupDocClass();
    onFinishRef.current();
  };

  useEffect(() => {
    if (ready) completeNow();
  }, [ready]);

  useEffect(() => {
    const events = new AbortController();
    const { signal } = events;
    const capture = { capture: true, signal };
    const skip = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) completeNow();
    };
    // Finishing inserts the welcome row on first launch. Remove the artwork now,
    // but keep the pressed button in place until the browser targets its click.
    const press = (event: PointerEvent) => {
      if (finishedRef.current || homePress.current !== null) return;
      if (event.button !== 0 || !(event.target instanceof Element && event.target.closest(".project-home"))) {
        completeNow();
        return;
      }
      homePress.current = event.pointerId;
      clearTimers();
      cleanupDocClass();
      setPhase(null);
      const release = (end?: PointerEvent) => {
        if (end && end.pointerId !== homePress.current) return;
        homePress.current = null;
        // Dragging away or losing capture need not produce a click.
        timersRef.current.push(window.setTimeout(completeNow, 0));
      };
      window.addEventListener("pointerup", release, capture);
      window.addEventListener("pointercancel", release, capture);
      window.addEventListener("blur", () => release(), { signal });
    };
    window.addEventListener("keydown", skip, { signal });
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const reduce = () => { if (motion.matches) completeNow(); };
    motion.addEventListener("change", reduce, { signal });

    if (motion.matches) {
      timersRef.current.push(window.setTimeout(completeNow, 220));
    } else {
      // Phase 1: Logo and progress ring (0ms -> 1150ms)
      // Phase 2: Logo surges forward toward the user with brief peak hangtime (1150ms -> 1720ms)
      timersRef.current.push(window.setTimeout(() => {
        if (finishedRef.current) return;
        setPhase("lunge");
      }, 1150));

      // Phase 3: Backdrop dissolves & Logo gracefully glides into top-left TitleBar logo (1720ms -> 2440ms)
      timersRef.current.push(window.setTimeout(() => {
        if (finishedRef.current) return;
        setDock(measureTitlebarLogo());
        document.documentElement.classList.add("is-splash-docking");
        // The destination is now fixed and the editor accepts pointer and keyboard activation.
        window.addEventListener("resize", completeNow, { signal });
        window.addEventListener("pointerdown", press, capture);
        window.addEventListener("click", completeNow, capture);
        setPhase("dock");
      }, 1720));

      // Phase 4: Seamless handoff, brand impact bounce & Fluent wave sweeping across the TitleBar (2440ms -> 2580ms)
      timersRef.current.push(window.setTimeout(() => {
        if (finishedRef.current) return;
        cleanupDocClass();
        if (!motion.matches) playTitlebarLanding(motion);
        setPhase("handoff");
      }, 2440));

      timersRef.current.push(window.setTimeout(completeNow, 2580));
    }

    return () => {
      events.abort();
      clearTimers();
      cleanupDocClass();
    };
  }, []);

  if (!phase) return null;
  const logoStyle = {
    "--dock-x": `${dock.dx}px`,
    "--dock-y": `${dock.dy}px`,
    "--dock-scale": String(dock.scale),
  } as CSSProperties;

  return (
    <div
      className={`pp-splash is-${phase}`}
      role="status"
      onClick={completeNow}
      aria-label={label("正在启动 PixelPen", "Launching PixelPen")}
    >
      <div className="pp-splash-backdrop" aria-hidden="true" />

      <div className="pp-splash-logo-stage" style={logoStyle}>
        <div className="pp-splash-glass" aria-hidden="true">
          <span className="pp-splash-sheen" />
        </div>
        <svg
          className="pp-splash-icon"
          viewBox="0 0 64 64"
          width="144"
          height="144"
          shapeRendering="geometricPrecision"
          aria-hidden="true"
        >
          <rect x="0.5" y="0.5" width="63" height="63" rx="14.5" fill="#c4ef89" />
          <path
            fill="#29392c"
            fillRule="evenodd"
            d="M28 12H52V36H44V44H36V52H12V28H20V20H28Z M36 20H44V28H36Z M28 28H36V36H28Z M20 36H28V44H20Z"
          />
        </svg>
      </div>

      <div className="pp-splash-meta">
        <div className="pp-splash-brand">
          <strong>PixelPen</strong>
          <span className="pp-splash-ver mono">v{version}</span>
        </div>
        <div className="pp-win11-ring" aria-hidden="true">
          <svg viewBox="0 0 28 28">
            <circle className="pp-win11-ring-track" cx="14" cy="14" r="11" />
            <circle className="pp-win11-ring-arc" cx="14" cy="14" r="11" />
          </svg>
        </div>
      </div>
    </div>
  );
}

export default StartupSplash;

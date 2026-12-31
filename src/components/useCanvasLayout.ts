import { useLayoutEffect, useRef, useState } from "react";
import type { ControlBarPosition } from "../core/settings";
import type { SplitView } from "../core/workspace";
import "./canvasLayout.css";

export function observeCanvasSize(measure: () => void, ...targets: Element[]) {
  const observer = new ResizeObserver(measure);
  for (const target of targets) observer.observe(target);
  measure();
  return () => observer.disconnect();
}

/** Measure the grid after the controls take their own track. Never overwrite a preferred
 * dock or ratio just because the window temporarily became smaller. */
export function useCanvasLayout(split: SplitView | undefined, preferredDock: ControlBarPosition, practiceReference = false) {
  const stage = useRef<HTMLDivElement>(null);
  const panes = useRef<HTMLDivElement>(null);
  const enabled = !!split?.enabled;
  const vertical = preferredDock === "left" || preferredDock === "right";
  const observe = !!split && (enabled || vertical);
  const [size, setSize] = useState({ width: 0, height: 0, panes: 0 });
  useLayoutEffect(() => {
    const shell = stage.current, grid = panes.current;
    if (!observe || !shell || !grid) return;
    const measure = () => {
      const width = shell.clientWidth, height = shell.clientHeight, panes = grid.clientWidth;
      setSize(old => old.width === width && old.height === height && old.panes === panes
        ? old : { width, height, panes });
    };
    return observeCanvasSize(measure, shell, grid);
  }, [observe]);

  // The lesson also needs room for its reference and an editable 11×11 grid.
  // Keep the saved dock untouched so closing the guide restores it immediately.
  const cramped = enabled ? size.width < 410 || size.height < 190 : size.width < (practiceReference ? 520 : 260);
  const dock = vertical && cramped ? "bottom" : preferredDock;
  // The ratio describes the divider's centre. Leave room for the ruler, artwork and
  // auxiliary toolbar at both extremes, even with the inspector manually reopened.
  const minimum = Math.max(0.28, Math.min(0.46, 123 / Math.max(1, size.panes)));
  const maximum = 1 - minimum;
  const constrain = (ratio: number) => Math.min(maximum, Math.max(minimum, ratio));
  const ratio = enabled ? constrain(split.ratio) : 0.5;
  return { stage, panes, dock, minimum, maximum, ratio, constrain };
}

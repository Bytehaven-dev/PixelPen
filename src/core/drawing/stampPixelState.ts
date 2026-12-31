import type { Pixels } from "../types";
import { pixelWords } from "./pixels";

type StampPixelState = "empty" | "hidden" | "visible";
const states = new WeakMap<Pixels, StampPixelState>();

/** The editor and library share immutable snapshots. Transparent RGB still
 * needs crop protection, but only visible ink makes a stamp usable. */
export function stampPixelState(pixels: Pixels): StampPixelState {
  const cached = states.get(pixels);
  if (cached) return cached;
  const words = pixelWords(pixels);
  let state: StampPixelState = "empty";
  for (let i = 0; i < words.length; i++) {
    if (!words[i]) continue;
    if (pixels[i * 4 + 3]) {
      state = "visible";
      break;
    }
    state = "hidden";
  }
  states.set(pixels, state);
  return state;
}

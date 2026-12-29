import type { NormalBrushMode } from "./normal/brush";
import type { Material3DChannel } from "./material3d/types";
import type { PbrLightingView } from "./pbr/lightingView";

export type EditChannel = PbrLightingView["channel"] | Exclude<Material3DChannel, "base">;
export type MaterialDisplay = "base" | "channel" | "overlay" | "lit";

/** The edit target and the canvas display are independent, per-tab choices. */
export type MaterialControls = {
  channel: EditChannel;
  is3D: boolean;
  enabled: boolean;
  canLight: boolean;
  trial: boolean;
  display: MaterialDisplay;
  brush: NormalBrushMode;
  select: (channel: EditChannel) => void;
  setDisplay: (display: MaterialDisplay) => void;
  setBrush: (mode: NormalBrushMode) => void;
  open: () => void;
};

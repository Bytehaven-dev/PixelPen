import { useEffect, useState } from "react";

export type RampAnchor = {
  base: string; pinned: boolean; follow: () => void; toggle: () => void; select: (color: string) => void;
};

/** Keep the original ramp when picking its own swatches. A new outside color follows automatically unless pinned. */
export function useRampAnchor(color: string): RampAnchor {
  const [anchor, setAnchor] = useState<{ base: string; selected?: string }>();
  const following = anchor?.selected !== undefined && anchor.selected !== color;
  const base = !anchor || following ? color : anchor.base;
  const pinned = !!anchor && anchor.selected === undefined;
  useEffect(() => { if (following) setAnchor(undefined); }, [following]);
  return {
    base, pinned,
    follow: () => { if (!pinned) setAnchor(undefined); },
    toggle: () => setAnchor(pinned ? undefined : { base }),
    select: (selected) => { if (!pinned) setAnchor({ base, selected }); },
  };
}

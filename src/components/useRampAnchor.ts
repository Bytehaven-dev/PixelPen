import { useCallback, useEffect, useMemo, useState } from "react";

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
  const follow = useCallback(() => { if (!pinned) setAnchor(undefined); }, [pinned]);
  const toggle = useCallback(() => setAnchor(pinned ? undefined : { base }), [pinned, base]);
  const select = useCallback((selected: string) => { if (!pinned) setAnchor({ base, selected }); }, [pinned, base]);
  // Keep the result identical between renders so memoized consumers (the color picker) can skip work.
  return useMemo(() => ({ base, pinned, follow, toggle, select }), [base, pinned, follow, toggle, select]);
}

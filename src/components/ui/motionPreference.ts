export function installMotionPreference() {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let input: AbortController | undefined;
  function sync() {
    if (reduced.matches) {
      if (input) return;
      // A command can arrive after the media query flips but before its change
      // event. Settle existing panels first so a newly opened one still enters.
      input = new AbortController();
      const options = { capture: true, signal: input.signal };
      window.addEventListener("keydown", sync, options);
      window.addEventListener("pointerdown", sync, options);
      return;
    }
    if (!input) return;
    input.abort();
    input = undefined;
    // Restoring motion reapplies CSS entrances to mounted nodes. Cancel those
    // before paint, leaving loops, transitions and manual playback alone.
    for (const animation of document.getAnimations()) {
      if (animation instanceof CSSAnimation && animation.animationName.startsWith("pp-")
        && animation.effect?.getTiming().iterations === 1) animation.cancel();
    }
  }
  sync();
  reduced.addEventListener("change", sync);
  return () => {
    reduced.removeEventListener("change", sync);
    input?.abort();
  };
}

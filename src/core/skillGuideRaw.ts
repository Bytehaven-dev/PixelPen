let cachedZh: string | null = null;
let cachedEn: string | null = null;

/** Lazy-loaded web fallback for the art guide markdown (desktop serves it directly from Rust). */
export async function loadArtGuideMarkdown(lang: "zh" | "en"): Promise<string> {
  if (lang === "en") {
    if (cachedEn === null) cachedEn = (await import("../../plugins/agent-skill/en/SKILL.md?raw")).default;
    return cachedEn;
  }
  if (cachedZh === null) cachedZh = (await import("../../plugins/agent-skill/SKILL.md?raw")).default;
  return cachedZh;
}

import { strToU8, zipSync } from "fflate";
import license from "../../LICENSES/CC-BY-SA-4.0.txt?raw";

// The desktop build writes the embedded documents from the MCP catalog.
// The web build has the same source files but no filesystem commands.
export function skillArchive(lang: "zh" | "en"): Blob {
  const files = import.meta.glob<string>("../../plugins/agent-skill/{*.md,references/*.md,en/SKILL.md,en/references/*.md}", {
    query: "?raw", import: "default", eager: true,
  });
  const entries: Record<string, Uint8Array> = { "pixelpen-studio/CC-BY-SA-4.0.txt": strToU8(license) };
  for (const [path, text] of Object.entries(files)) {
    const file = path.split("/agent-skill/")[1];
    const english = file.startsWith("en/");
    if (file !== "INSTALL.md" && file !== "LICENSE.md" && english !== (lang === "en")) continue;
    entries["pixelpen-studio/" + (english ? file.slice(3) : file)] = strToU8(text);
  }
  return new Blob([new Uint8Array(zipSync(entries))], { type: "application/zip" });
}

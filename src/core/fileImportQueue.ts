import { pathKey } from "./projectAssets";

/** Keep one decode in flight and activate tabs in selection order, including after a bad file. */
export async function runImportQueue(
  paths: readonly string[],
  open: (path: string) => Promise<void>,
): Promise<{ path: string; error: unknown }[]> {
  const failures: { path: string; error: unknown }[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    const key = pathKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await open(path);
    } catch (error) {
      failures.push({ path, error });
    }
  }
  return failures;
}

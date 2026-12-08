export type CommandPaletteItem = {
  id: string;
  title: string;
  category: string;
  shortcut?: string;
  keywords?: string;
  checked?: boolean;
  disabled?: boolean;
  run: () => void;
};

type SearchableItem = Pick<CommandPaletteItem, "title" | "category" | "shortcut" | "keywords">;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function subsequenceScore(haystack: string, needle: string, base: number, floor: number): number | null {
  let cursor = 0;
  let score = base;
  let consecutive = 0;

  for (let i = 0; i < needle.length; i++) {
    const ch = needle[i];
    const found = haystack.indexOf(ch, cursor);
    if (found < 0) return null;
    if (found === cursor && i > 0) {
      consecutive++;
      score += 18 * consecutive;
    } else {
      consecutive = 0;
      score -= Math.min(found - cursor, 16) * 2;
    }
    if (found === 0 || /[\s·/()\-_]/.test(haystack[found - 1])) {
      score += 12;
    }
    cursor = found + 1;
  }

  return Math.max(floor, score);
}

/** Computes a fuzzy relevance score for a command palette item, or null when unmatched. */
export function scoreCommandMatch(item: SearchableItem, query: string): number | null {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return 0;

  const title = item.title.toLowerCase();
  const meta = [item.keywords ?? "", item.category, item.shortcut ?? ""].join(" ").toLowerCase();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  let total = 0;

  for (const token of tokens) {
    if (title === token) {
      total += 1200;
      continue;
    }
    if (title.startsWith(token)) {
      total += 900;
      continue;
    }
    const wordBoundary = new RegExp(`(?:^|[\\s·/()\\-_])${escapeRegExp(token)}`);
    if (wordBoundary.test(title)) {
      total += 750;
      continue;
    }
    const titleIndex = title.indexOf(token);
    if (titleIndex >= 0) {
      total += 600 - Math.min(titleIndex, 100);
      continue;
    }
    const metaIndex = meta.indexOf(token);
    if (metaIndex >= 0) {
      total += 380 - Math.min(metaIndex, 100);
      continue;
    }
    const titleFuzzy = subsequenceScore(title, token, 220, 40);
    if (titleFuzzy !== null) {
      total += titleFuzzy;
      continue;
    }
    const metaFuzzy = subsequenceScore(meta, token, 120, 20);
    if (metaFuzzy !== null) {
      total += metaFuzzy;
      continue;
    }
    return null;
  }

  return total;
}

/** Filters and ranks command palette entries for the given search query. */
export function filterCommandItems<T extends SearchableItem & { disabled?: boolean }>(
  items: readonly T[],
  query: string,
  options: { includeDisabled?: boolean } = {},
): T[] {
  const includeDisabled = options.includeDisabled ?? false;
  const visible = includeDisabled ? items : items.filter((item) => !item.disabled);
  if (!query.trim()) return [...visible];

  const scored: Array<{ item: T; score: number; index: number }> = [];
  for (let index = 0; index < visible.length; index++) {
    const item = visible[index];
    const score = scoreCommandMatch(item, query);
    if (score !== null) {
      scored.push({ item, score, index });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map(({ item }) => item);
}

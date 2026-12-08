import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, Search, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { filterCommandItems } from "../core/commandPalette";
import type { CommandPaletteItem } from "../core/commandPalette";
import { t } from "../core/i18n";
import type { Locale } from "../core/settings";

export type UiCommandPaletteItem = CommandPaletteItem & { icon?: LucideIcon };

export type CommandPaletteProps = {
  open: boolean;
  items: readonly UiCommandPaletteItem[];
  locale: Locale;
  onClose: () => void;
};

/** Keyboard-first fuzzy command palette aggregating menus, tools, and open document tabs. */
export function CommandPalette({ open, items, locale, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<Element | null>(null);

  const filtered = useMemo(() => filterCommandItems(items, query), [items, query]);
  const boundedIndex = filtered.length ? Math.min(activeIndex, filtered.length - 1) : -1;

  useLayoutEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement;
    setQuery("");
    setActiveIndex(0);
    inputRef.current?.focus({ preventScroll: true });
    return () => {
      const target = previousFocusRef.current;
      if (target instanceof HTMLElement && document.contains(target)) {
        target.focus({ preventScroll: true });
      }
    };
  }, [open, locale]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useLayoutEffect(() => {
    if (!open || boundedIndex < 0) return;
    listRef.current
      ?.querySelector<HTMLButtonElement>(`[data-palette-index="${boundedIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, boundedIndex]);

  if (!open) return null;

  function execute(item: CommandPaletteItem | undefined) {
    if (!item || item.disabled) return;
    onClose();
    item.run();
  }

  return (
    <div
      className="pp-palette-backdrop"
      role="presentation"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="pp-palette"
        role="dialog"
        aria-modal="true"
        aria-label={t("palette.title")}
        data-shortcuts-local
        onKeyDown={(event) => {
          if (event.key === "Escape" || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k")) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          if (event.key === "ArrowDown") {
            event.preventDefault();
            if (filtered.length) setActiveIndex((i) => (i + 1) % filtered.length);
            return;
          }
          if (event.key === "ArrowUp") {
            event.preventDefault();
            if (filtered.length) setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length);
            return;
          }
          if (event.key === "Home") {
            event.preventDefault();
            setActiveIndex(0);
            return;
          }
          if (event.key === "End") {
            event.preventDefault();
            if (filtered.length) setActiveIndex(filtered.length - 1);
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            execute(filtered[boundedIndex]);
          }
        }}
      >
        <div className="pp-palette-search">
          <Search size={15} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            placeholder={t("palette.placeholder")}
            aria-label={t("palette.title")}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          {query && (
            <button
              type="button"
              className="pp-icon"
              aria-label={t("common.close")}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>

        <div ref={listRef} className="pp-palette-list" role="listbox" aria-label={t("palette.title")}>
          {filtered.length ? (
            filtered.map((item, index) => {
              const selected = index === boundedIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-palette-index={index}
                  className={"pp-palette-item" + (selected ? " is-selected" : "")}
                  onMouseEnter={() => setActiveIndex(index)}
                  onMouseMove={() => { if (boundedIndex !== index) setActiveIndex(index); }}
                  onClick={() => execute(item)}
                >
                  {item.icon && <span className="pp-palette-icon" aria-hidden="true"><item.icon size={14} /></span>}
                  <span className="pp-palette-cat">{item.category}</span>
                  <span className="pp-palette-name">{item.title}</span>
                  {item.checked && <Check size={13} className="pp-palette-check" aria-hidden="true" />}
                  {item.shortcut && <kbd className="mono">{item.shortcut}</kbd>}
                </button>
              );
            })
          ) : (
            <div className="pp-palette-empty">{t("palette.empty")}</div>
          )}
        </div>
      </section>
    </div>
  );
}

export default CommandPalette;

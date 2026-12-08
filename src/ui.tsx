import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { Check, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { getLocale } from "./core/i18n";

export function label(chinese: string, english: string): string {
  return getLocale() === "en-US" ? english : chinese;
}

export type TemplateKind = "sprite" | "autotile" | "dungeon" | "ui";
export function templateOptions(): ReadonlyArray<readonly [TemplateKind, string]> {
  return [
    ["sprite", label("32×32 角色精灵", "32×32 Character sprite")],
    ["autotile", label("16×16 · 47 格自动瓦片", "16×16 · 47-tile autotile")],
    ["dungeon", label("16×16 地下城瓦片地图", "16×16 Dungeon tilemap")],
    ["ui", label("64×64 UI 九宫格", "64×64 UI nine-slice")],
  ];
}

type ButtonProps = {
  icon: LucideIcon; title: string; click: (event: MouseEvent<HTMLButtonElement>) => void;
  active?: boolean; disabled?: boolean; className?: string; children?: ReactNode;
};
export function IconButton({ icon: Icon, title, click, active, disabled, className = "", children }: ButtonProps) {
  return <button type="button" className={"icon-button " + className} aria-label={title} title={title} onClick={click}
    aria-pressed={active} disabled={disabled}><Icon aria-hidden />{children}</button>;
}

export type MenuItem = { text: string; action: () => void; keys?: string; checked?: boolean; disabled?: boolean } | null;
export type MenuState = { x: number; y: number; items: MenuItem[] };
export type OpenMenu = (anchor: HTMLElement | { x: number; y: number }, items: MenuItem[]) => void;
export function Popup({ menu, close }: { menu: MenuState; close: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current!;
    const previous = document.activeElement;
    element.style.left = Math.max(6, Math.min(menu.x, innerWidth - element.offsetWidth - 6)) + "px";
    element.style.top = Math.max(6, Math.min(menu.y, innerHeight - element.offsetHeight - 6)) + "px";
    element.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    return () => {
      if (element.contains(document.activeElement) && previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, [menu]);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [close]);
  return <div className="popup" ref={box} role="menu" onKeyDown={(event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = [...box.current!.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const selected = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : (selected + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  }}>{menu.items.map((item, i) => item ? <button type="button" key={i} role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
    aria-checked={item.checked} disabled={item.disabled} onClick={() => { close(); item.action(); }}>
    <span className="menu-check">{item.checked && <Check size={15} />}</span>{item.text}{item.keys && <kbd>{item.keys}</kbd>}
  </button> : <hr key={i} />)}</div>;
}

export function Dialog({ title, children, close, className = "", heading = true }: {
  title: string; children: ReactNode; close: () => void; className?: string; heading?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} className={"dialog " + className} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); close(); }}>
    {heading ? <div className="dialog-head"><h2 id={titleId}>{title}</h2>
      <IconButton icon={X} title={label("关闭对话框", "Close dialog")} click={close} /></div> : <span id={titleId} hidden>{title}</span>}
    {children}
  </dialog>;
}


type SortTarget = { key: string; fraction: number };
type DragSession = { pointer: number; key: string; x: number; y: number; list: HTMLElement; moving: boolean };

export function usePointerSort(axis: "x" | "y", onDrop: (source: string, target: SortTarget) => void) {
  const [active, setActive] = useState<{ key: string; target?: string }>();
  const session = useRef<DragSession | null>(null);
  const suppressClick = useRef(false);
  const latest = useRef(onDrop);
  latest.current = onDrop;
  useEffect(() => {
    function targetAt(event: PointerEvent, list: HTMLElement): SortTarget | undefined {
      const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-sort-key]");
      const key = row?.dataset.sortKey;
      if (!row || !key || row.closest("[data-sort-list]") !== list) return;
      const rect = row.getBoundingClientRect();
      const fraction = axis === "x" ? (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height;
      return { key, fraction };
    }
    function move(event: PointerEvent) {
      const drag = session.current;
      if (!drag || event.pointerId !== drag.pointer) return;
      if (!drag.moving) {
        if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
        drag.moving = true;
        drag.list.setPointerCapture(event.pointerId);
      }
      event.preventDefault();
      const bounds = drag.list.getBoundingClientRect();
      if (axis === "x" && event.clientY >= bounds.top && event.clientY <= bounds.bottom) {
        if (event.clientX > bounds.right - 14) drag.list.scrollLeft += 14;
        if (event.clientX < bounds.left + 14) drag.list.scrollLeft -= 14;
      }
      if (axis === "y" && event.clientX >= bounds.left && event.clientX <= bounds.right) {
        if (event.clientY > bounds.bottom - 14) drag.list.scrollTop += 14;
        if (event.clientY < bounds.top + 14) drag.list.scrollTop -= 14;
      }
      const target = targetAt(event, drag.list)?.key;
      setActive((current) => current?.key === drag.key && current.target === target ? current : { key: drag.key, target });
    }
    function finish(event: PointerEvent) {
      const drag = session.current;
      if (!drag || event.pointerId !== drag.pointer) return;
      session.current = null;
      if (!drag.moving) return;
      const target = event.type === "pointerup" ? targetAt(event, drag.list) : undefined;
      if (drag.list.hasPointerCapture(event.pointerId)) drag.list.releasePointerCapture(event.pointerId);
      suppressClick.current = true;
      window.setTimeout(() => { suppressClick.current = false; }, 0);
      setActive(undefined);
      if (target && target.key !== drag.key) latest.current(drag.key, target);
    }
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, [axis]);
  return {
    active,
    start(event: ReactPointerEvent<HTMLElement>, key: string) {
      if (event.button !== 0 || session.current) return;
      const list = event.currentTarget.closest<HTMLElement>("[data-sort-list]");
      if (list) session.current = { pointer: event.pointerId, key, list, x: event.clientX, y: event.clientY, moving: false };
    },
    guardClick(event: MouseEvent<HTMLElement>) {
      if (!suppressClick.current) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { Check, ChevronRight, X } from "lucide-react";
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
  active?: boolean; disabled?: boolean; className?: string; tourId?: string; children?: ReactNode;
};
export function IconButton({ icon: Icon, title, click, active, disabled, className = "", tourId, children }: ButtonProps) {
  return <button type="button" className={"icon-button " + className} aria-label={title} data-tip={title} data-tour={tourId} onClick={click}
    aria-pressed={active} disabled={disabled}><Icon aria-hidden />{children}</button>;
}

export type MenuItem = {
  text: string;
  icon?: LucideIcon;
  action?: () => void;
  children?: MenuItem[];
  keys?: string;
  checked?: boolean;
  disabled?: boolean;
} | null;
export type MenuState = {
  x: number;
  y: number;
  items: MenuItem[];
  anchorRect?: { left: number; right: number; top: number; bottom: number };
  align?: "left" | "right";
};
export type OpenMenu = (anchor: HTMLElement | { x: number; y: number }, items: MenuItem[]) => void;

type SubmenuState = {
  index: number;
  x: number;
  y: number;
  anchorRight: number;
  anchorLeft: number;
  items: MenuItem[];
};

function MenuPane({
  items, x, y, anchorLeft, anchorRect, align, focusFirst, onCloseAll, onCloseSelf, onRegisterBox,
}: {
  items: MenuItem[];
  x: number;
  y: number;
  anchorLeft?: number;
  anchorRect?: { left: number; right: number; top: number; bottom: number };
  align?: "left" | "right";
  focusFirst: boolean;
  onCloseAll: () => void;
  onCloseSelf: () => void;
  onRegisterBox: (el: HTMLDivElement | null) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [submenu, setSubmenu] = useState<SubmenuState | null>(null);
  const subBox = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const element = box.current!;
    onRegisterBox(element);
    const fitsRight = x + element.offsetWidth + 6 <= innerWidth;
    const rawX = align === "right" && anchorRect ? anchorRect.right - element.offsetWidth : x;
    const left = Math.round(anchorLeft !== undefined && !fitsRight
      ? Math.max(6, anchorLeft - element.offsetWidth + 2)
      : Math.max(6, Math.min(rawX, innerWidth - element.offsetWidth - 6)));
    const fitsBelow = y + element.offsetHeight + 6 <= innerHeight;
    const preferAbove = Boolean(anchorRect && !fitsBelow && anchorRect.top - 3 > innerHeight - anchorRect.bottom);
    const rawY = preferAbove && anchorRect ? anchorRect.top - 3 - element.offsetHeight : y;
    const top = Math.round(Math.max(6, Math.min(rawY, innerHeight - element.offsetHeight - 6)));
    element.style.left = left + "px";
    element.style.top = top + "px";
    if (focusFirst) {
      element.focus({ preventScroll: true });
    }
    return () => onRegisterBox(null);
  }, [items, x, y, anchorLeft, anchorRect, align, focusFirst, onRegisterBox]);

  useEffect(() => {
    setSubmenu(null);
  }, [items]);

  function openSubmenu(index: number, button: HTMLButtonElement, children: MenuItem[]) {
    const rect = button.getBoundingClientRect();
    setSubmenu({
      index,
      x: rect.right - 2,
      y: rect.top - 4,
      anchorLeft: rect.left,
      anchorRight: rect.right,
      items: children,
    });
  }

  const hasLeadColumn = items.some((item) => item && (item.checked !== undefined || item.icon !== undefined));

  return <>
    <div
      className={"popup" + (anchorLeft !== undefined ? " popup-sub" : "")}
      ref={box}
      role="menu"
      tabIndex={-1}
      onMouseLeave={() => {
        if (!submenu) box.current?.focus({ preventScroll: true });
      }}
      onKeyDown={(event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseSelf();
        return;
      }
      if (event.key === "ArrowLeft" && anchorLeft !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        onCloseSelf();
        return;
      }
      if (event.key === "ArrowRight") {
        const activeButton = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
        const buttons = [...box.current!.querySelectorAll<HTMLButtonElement>("button[data-menu-idx]")];
        if (activeButton && buttons.includes(activeButton)) {
          const idx = Number(activeButton.dataset.menuIdx);
          const item = items[idx];
          if (item?.children?.length && !item.disabled) {
            event.preventDefault();
            event.stopPropagation();
            openSubmenu(idx, activeButton, item.children);
          }
        }
        return;
      }
      if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const buttons = [...box.current!.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      if (!buttons.length) return;
      const selected = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0
        : event.key === "End" ? buttons.length - 1
          : selected < 0 ? (event.key === "ArrowUp" ? buttons.length - 1 : 0)
            : (selected + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next]?.focus({ preventScroll: true });
    }}>
      {items.map((item, i) => item ? (
        <button
          type="button"
          key={i}
          data-menu-idx={i}
          data-submenu-open={submenu?.index === i ? "true" : undefined}
          role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
          aria-checked={item.checked}
          aria-haspopup={item.children?.length ? "menu" : undefined}
          aria-expanded={item.children?.length ? submenu?.index === i : undefined}
          disabled={item.disabled}
          onMouseEnter={(event) => {
            if (!item.disabled) event.currentTarget.focus({ preventScroll: true });
            if (item.children?.length && !item.disabled) {
              openSubmenu(i, event.currentTarget, item.children);
            } else {
              setSubmenu(null);
            }
          }}
          onClick={(event) => {
            if (item.children?.length) {
              event.stopPropagation();
              openSubmenu(i, event.currentTarget, item.children);
              return;
            }
            onCloseAll();
            item.action?.();
          }}
        >
          {hasLeadColumn && (
            <span className={"menu-lead" + (item.checked ? " is-checked" : "")} aria-hidden="true">
              {item.checked ? <Check size={14} strokeWidth={2.4} /> : item.icon ? <item.icon size={14} /> : null}
            </span>
          )}
          <span className="menu-text">{item.text}</span>
          {item.keys && <kbd>{item.keys}</kbd>}
          {item.children?.length ? <ChevronRight size={13} className="menu-arrow" aria-hidden="true" /> : null}
        </button>
      ) : <hr key={i} />)}
    </div>
    {submenu && (
      <MenuPane
        items={submenu.items}
        x={submenu.x}
        y={submenu.y}
        anchorLeft={submenu.anchorLeft}
        focusFirst
        onCloseAll={onCloseAll}
        onCloseSelf={() => {
          const trigger = box.current?.querySelector<HTMLButtonElement>(`button[data-menu-idx="${submenu.index}"]`);
          setSubmenu(null);
          trigger?.focus({ preventScroll: true });
        }}
        onRegisterBox={(el) => { subBox.current = el; }}
      />
    )}
  </>;
}

export function Popup({ menu, close }: { menu: MenuState; close: () => void }) {
  const boxes = useRef(new Set<HTMLDivElement>());
  const previousFocus = useRef<Element | null>(null);

  useLayoutEffect(() => {
    previousFocus.current = document.activeElement;
    return () => {
      const target = previousFocus.current;
      if (target instanceof HTMLElement && document.contains(target)) {
        target.focus({ preventScroll: true });
      }
    };
  }, [menu]);

  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      for (const el of boxes.current) {
        if (el.contains(target)) return;
      }
      close();
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [close]);

  const registerBox = useRef((el: HTMLDivElement | null) => {
    if (el) boxes.current.add(el);
    else {
      for (const existing of [...boxes.current]) {
        if (!document.contains(existing)) boxes.current.delete(existing);
      }
    }
  });

  return (
    <MenuPane
      items={menu.items}
      x={menu.x}
      y={menu.y}
      anchorRect={menu.anchorRect}
      align={menu.align}
      focusFirst
      onCloseAll={close}
      onCloseSelf={close}
      onRegisterBox={registerBox.current}
    />
  );
}

export function Dialog({ title, icon: TitleIcon, children, close, className = "", heading = true }: {
  title: string; icon?: LucideIcon; children: ReactNode; close: () => void; className?: string; heading?: boolean;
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
    {heading ? <div className="dialog-head"><h2 id={titleId}>{TitleIcon && <TitleIcon size={16} style={{ color: "var(--accent)" }} aria-hidden="true" />}{title}</h2>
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

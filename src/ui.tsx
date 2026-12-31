import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEventHandler, RefObject, WheelEvent, MouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { Check, ChevronRight, Search, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { TEMPLATE_SIZE } from "./core/canvasSize";
import { getLocale } from "./core/i18n";

export function label(chinese: string, english: string): string {
  return getLocale() === "en-US" ? english : chinese;
}

export function syncProfilesLabel(): string {
  return label("同步当前工程 · 全部预设", "Sync all profiles · Current project");
}

export type TemplateKind = keyof typeof TEMPLATE_SIZE;
const templateTitles: Record<TemplateKind, readonly [string, string]> = {
  sprite: ["空白画布", "Blank canvas"],
  autotile: ["47 格自动瓦片模板", "47-tile template"],
  dungeon: ["地下城瓦片地图", "Dungeon tilemap"],
  ui: ["UI 九宫格", "UI nine-slice"],
};

export function templateInfo(kind: TemplateKind) {
  const title = label(...templateTitles[kind]);
  const size = TEMPLATE_SIZE[kind].join("×");
  const detail = kind === "sprite" ? label("单帧", "One frame")
    : kind === "ui" ? label("四边各 16 px", "16 px insets")
    : label("单格 16×16", "16×16 tiles");
  return { title, size, detail };
}

export function templateOptions(): ReadonlyArray<readonly [TemplateKind, string]> {
  return (Object.keys(templateTitles) as TemplateKind[]).map(kind => {
    const { title, size } = templateInfo(kind);
    return [kind, kind === "autotile" ? title : `${size} ${title}`];
  });
}

type ButtonProps = {
  icon: LucideIcon; title: string; click: (event: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean; className?: string; tourId?: string; children?: ReactNode;
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
} & (
  | { active?: boolean; popup?: never; expanded?: never }
  | { active?: never; popup: "dialog" | "menu"; expanded: boolean }
);
export function IconButton({ icon: Icon, title, click, active, popup, expanded, disabled, className = "", tourId, children, onContextMenu }: ButtonProps) {
  return <button type="button" className={"icon-button " + className} aria-label={title} data-tip={title} data-tour={tourId} onClick={click}
    onContextMenu={onContextMenu} aria-pressed={active} aria-haspopup={popup} aria-expanded={expanded}
    disabled={disabled}><Icon aria-hidden />{children}</button>;
}

export function SearchField({ value, onChange, placeholder, ariaLabel = placeholder, disabled,
  inputRef, inputClass, autoFocus, onKeyDown, onClose }: {
  value: string; onChange: (value: string) => void; placeholder: string; ariaLabel?: string;
  disabled?: boolean; inputRef?: RefObject<HTMLInputElement | null>; inputClass?: string;
  autoFocus?: boolean; onKeyDown?: KeyboardEventHandler<HTMLInputElement>; onClose?: () => void;
}) {
  const local = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? local;
  return <div className="pp-search">
    <Search size={14} aria-hidden />
    <input ref={ref} type="search" className={inputClass} autoFocus={autoFocus}
      value={value} disabled={disabled} aria-label={ariaLabel} placeholder={placeholder}
      onChange={event => onChange(event.currentTarget.value)} onKeyDown={onKeyDown} />
    {(value || onClose) && <IconButton icon={X} disabled={disabled}
      title={onClose ? label("清除搜索", "Clear search") : label("清空搜索", "Clear search")}
      click={onClose ?? (() => { onChange(""); ref.current?.focus(); })} />}
  </div>;
}

export function scrollToolbar(event: WheelEvent<HTMLElement>) {
  const row = event.currentTarget;
  const target = event.target;
  if (event.deltaX || event.ctrlKey || event.shiftKey || target instanceof HTMLInputElement && target === document.activeElement) return;
  if (target instanceof Element && target.closest(".pp-select-popover, .pp-timeline-onion-settings")) return;
  if (row.scrollWidth > row.clientWidth) row.scrollLeft += event.deltaY;
}

export type MenuItem = {
  text: string;
  detail?: string;
  description?: string;
  commandId?: string;
  keywords?: string;
  icon?: LucideIcon;
  action?: () => void;
  children?: MenuItem[];
  keys?: string;
  checked?: boolean;
  disabled?: boolean;
} | null;
type MenuPoint = { x: number; y: number };
export type MenuState = {
  items: MenuItem[];
  align?: "left" | "right";
  source?: "titlebar" | "control";
} & ({ anchor: HTMLElement } | (MenuPoint & { anchor?: undefined }));
export type OpenMenu = (
  anchor: HTMLElement | MenuPoint,
  items: MenuItem[],
  source?: "titlebar" | "control",
) => void;

type SubmenuState = {
  index: number;
  trigger: HTMLButtonElement;
  items: MenuItem[];
};

// Keep keyboard navigation local to the menu, even over a scrollable workspace.
function revealMenuItem(pane: HTMLElement, button: HTMLElement) {
  const top = button.offsetTop;
  const bottom = top + button.offsetHeight;
  if (top < pane.scrollTop) pane.scrollTop = top;
  else if (bottom > pane.scrollTop + pane.clientHeight) pane.scrollTop = bottom - pane.clientHeight;
}

function positionMenu(pane: HTMLElement, anchor: HTMLElement | MenuPoint, titlebar: Element | null,
  nested: boolean, align?: MenuState["align"]) {
  const margin = 6;
  // Never move a titlebar menu (including a nested pane) over a hover target.
  const minY = titlebar ? Math.ceil(titlebar.getBoundingClientRect().bottom) : margin;
  pane.style.maxHeight = titlebar ? Math.max(0, innerHeight - minY - margin) + "px" : "";
  const width = pane.offsetWidth;
  const height = pane.offsetHeight;
  let x: number, y: number;
  if (anchor instanceof HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    const slot = anchor.closest(".rail .tool-family");
    const rail = slot?.closest(".rail")?.getBoundingClientRect();
    if (slot && rail) {
      // Both the tool and its corner keep their own focus, but share the same flyout origin.
      const button = slot.getBoundingClientRect();
      x = rail.right + margin;
      y = Math.max(rail.top, button.top + (button.height - height) / 2);
    } else if (nested) {
      const parentBox = anchor.closest(".popup")?.getBoundingClientRect() ?? rect;
      x = parentBox.right + 4;
      if (x + width + margin > innerWidth && parentBox.left > innerWidth - parentBox.right) {
        x = parentBox.left - width - 4;
      }
      y = rect.top - 6;
    } else {
      x = align === "right" ? rect.right - width : rect.left;
      y = rect.bottom + 3;
      if (!titlebar && y + height + margin > innerHeight && rect.top - 3 > innerHeight - rect.bottom) {
        y = rect.top - 3 - height;
      }
    }
  } else {
    ({ x, y } = anchor);
  }
  pane.style.left = Math.round(Math.max(margin, Math.min(x, innerWidth - width - margin))) + "px";
  pane.style.top = Math.round(Math.max(minY, Math.min(y, innerHeight - height - margin))) + "px";
  const focused = document.activeElement;
  if (focused instanceof HTMLButtonElement && pane.contains(focused)) revealMenuItem(pane, focused);
}

type LiveMenuItems = readonly (NonNullable<MenuItem> & { commandId: string })[];

function MenuPane({
  items: baseItems, anchor, titlebar, nested = false, depth = 0, align, ariaLabel, badges, liveItems, onCloseAll, onCloseSelf, onRegisterBox, onEnterSubmenu, dismiss,
}: {
  items: MenuItem[];
  badges?: ReadonlyMap<string, ReactNode>;
  liveItems?: LiveMenuItems;
  anchor: HTMLElement | MenuPoint;
  titlebar: Element | null;
  nested?: boolean;
  depth?: number;
  align?: MenuState["align"];
  ariaLabel?: string;
  dismiss: () => void;
  onCloseAll: (item?: NonNullable<MenuItem>) => void;
  onCloseSelf: () => void;
  onRegisterBox: (el: HTMLDivElement) => () => void;
  onEnterSubmenu?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [submenu, setSubmenu] = useState<SubmenuState | null>(null);
  const hoverTimer = useRef<number | null>(null);
  const hasBadges = !!badges;
  // The open menu owns focus and scroll. Live commands can arrive or expire independently.
  const items = liveItems?.length ? [...baseItems, null, ...liveItems] : baseItems;
  const focusedCommand = useRef<string | undefined>(undefined);

  function clearHoverTimer() {
    if (hoverTimer.current !== null) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  }

  function cancelPendingHover() {
    clearHoverTimer();
    onEnterSubmenu?.();
  }

  useEffect(() => clearHoverTimer, []);

  useLayoutEffect(() => {
    const id = focusedCommand.current;
    if (!id || liveItems?.some(item => item.commandId === id)) return;
    focusedCommand.current = undefined;
    // A removed button loses focus to the body. Never activate its replacement.
    if (document.activeElement === document.body) box.current?.focus({ preventScroll: true });
  }, [liveItems]);

  useLayoutEffect(() => {
    const element = box.current!;
    const unregister = onRegisterBox(element);
    const reposition = () => {
      // Responsive titlebars can replace the trigger with a compact menu.
      if (anchor instanceof HTMLElement && !anchor.getClientRects().length) {
        dismiss();
        return;
      }
      positionMenu(element, anchor, titlebar, nested, align);
    };
    clearHoverTimer();
    setSubmenu(null);
    element.scrollTop = 0;
    element.focus({ preventScroll: true });
    reposition();
    const observer = new ResizeObserver(reposition);
    if (hasBadges) observer.observe(element);
    if (anchor instanceof HTMLElement) observer.observe(anchor);
    const rail = anchor instanceof HTMLElement && anchor.closest(".rail");
    if (rail) observer.observe(rail);
    if (titlebar) observer.observe(titlebar);
    // Paging can move the trigger out of view. Keep focus on the scroller without undoing the scroll.
    const fields = anchor instanceof HTMLElement ? anchor.closest<HTMLElement>(".control-fields") : null;
    const left = fields?.scrollLeft, top = fields?.scrollTop;
    const dismissOnScroll = () => {
      if (!fields || (fields.scrollLeft === left && fields.scrollTop === top)) return;
      if (element.contains(document.activeElement)) fields.focus({ preventScroll: true });
      dismiss();
    };
    fields?.addEventListener("scroll", dismissOnScroll);
    window.addEventListener("resize", reposition);
    return () => {
      unregister();
      observer.disconnect();
      fields?.removeEventListener("scroll", dismissOnScroll);
      window.removeEventListener("resize", reposition);
    };
  }, [anchor, align, baseItems, nested, titlebar, hasBadges, onRegisterBox, dismiss]);

  function openSubmenu(index: number, button: HTMLButtonElement, children: MenuItem[]) {
    clearHoverTimer();
    setSubmenu({ index, trigger: button, items: children });
  }

  const hasLeadColumn = items.some((item) => item && (item.checked !== undefined || item.icon !== undefined));

  return <>
    <div
      className={"popup" + (nested ? " popup-sub" : titlebar ? " popup-titlebar" : "")}
      style={depth > 0 ? { zIndex: 32 + depth } : undefined}
      ref={box}
      role="menu" aria-label={ariaLabel}
      tabIndex={-1}
      onMouseEnter={() => { onEnterSubmenu?.(); }}
      onMouseMove={(event) => {
        // Keyboard scrolling can fire mouseenter under a stationary pointer.
        // Only actual movement should switch the highlighted command.
        onEnterSubmenu?.();
        const button = (event.target as Element).closest<HTMLButtonElement>("button[data-menu-idx]");
        if (!button) return;
        const index = Number(button.dataset.menuIdx);
        if (submenu?.index === index) {
          clearHoverTimer();
          return;
        }
        const pane = event.currentTarget;
        const children = items[index]?.children;
        const activate = () => {
          if (!button.isConnected) return;
          if (children?.length && !button.disabled) openSubmenu(index, button, children);
          else {
            (button.disabled ? pane : button).focus({ preventScroll: true });
            if (submenu) setSubmenu(null);
          }
        };
        if (submenu) {
          // Keep Enter in the open submenu until the pointer actually switches rows.
          clearHoverTimer();
          hoverTimer.current = window.setTimeout(() => {
            hoverTimer.current = null;
            activate();
          }, 150);
        } else activate();
      }}
      onMouseLeave={() => {
        clearHoverTimer();
        if (!submenu) box.current?.focus({ preventScroll: true });
      }}
      onKeyDown={(event) => {
        cancelPendingHover();
        if (event.key === "Tab") {
          // Native Tab/Shift+Tab must continue from the invoking control.
          event.stopPropagation();
          onCloseAll();
          return;
        }
        if (event.key === "Escape" || (event.key === "ArrowLeft" && nested)) {
          event.preventDefault();
          event.stopPropagation();
          onCloseSelf();
          return;
        }
        if (event.key === "ArrowRight" && event.target instanceof HTMLButtonElement) {
          const index = Number(event.target.dataset.menuIdx);
          const item = items[index];
          if (item?.children?.length && !item.disabled) {
            event.preventDefault();
            event.stopPropagation();
            openSubmenu(index, event.target, item.children);
          }
          return;
        }
        if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")];
        if (!buttons.length) return;
        const selected = buttons.findIndex(button => button === event.target);
        const next = event.key === "Home" ? 0
          : event.key === "End" ? buttons.length - 1
            : selected < 0 ? (event.key === "ArrowUp" ? buttons.length - 1 : 0)
              : (selected + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
        buttons[next].focus({ preventScroll: true });
        revealMenuItem(event.currentTarget, buttons[next]);
      }}>
      {items.map((item, i) => item ? (
        <button
          type="button"
          tabIndex={-1}
          key={i < baseItems.length ? i : item.commandId}
          onFocus={liveItems ? () => { focusedCommand.current = i < baseItems.length ? undefined : item.commandId; } : undefined}
          data-menu-idx={i}
          data-submenu-open={submenu?.index === i ? "true" : undefined}
          role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
          aria-checked={item.checked}
          aria-description={item.description}
          data-tip={item.description}
          aria-haspopup={item.children?.length ? "menu" : undefined}
          aria-expanded={item.children?.length ? submenu?.index === i : undefined}
          disabled={item.disabled}
          onMouseDown={(event) => {
            if (item.children?.length) event.preventDefault();
          }}
          onClick={(event) => {
            if (item.children?.length) {
              event.stopPropagation();
              openSubmenu(i, event.currentTarget, item.children);
              return;
            }
            onCloseAll(item);
          }}
        >
          {hasLeadColumn && (
            <span className={"menu-lead" + (item.checked ? " is-checked" : "")} aria-hidden="true">
              {item.checked ? <Check size={14} strokeWidth={2.4} /> : item.icon ? <item.icon size={14} /> : null}
            </span>
          )}
          <span className="menu-text">{item.text}</span>
          {item.commandId && badges?.get(item.commandId)}
          {item.detail && <span className="menu-detail">{item.detail}</span>}
          {item.keys && <kbd>{item.keys}</kbd>}
          {item.children?.length ? <ChevronRight size={13} className="menu-arrow" aria-hidden="true" /> : null}
        </button>
      ) : <hr key={i} />)}
    </div>
    {submenu && items[submenu.index]?.children === submenu.items && (
      <MenuPane
        items={submenu.items}
        anchor={submenu.trigger}
        nested
        depth={depth + 1}
        titlebar={titlebar}
        ariaLabel={items[submenu.index]?.text}
        dismiss={dismiss}
        onCloseAll={onCloseAll}
        onCloseSelf={() => {
          clearHoverTimer();
          setSubmenu(null);
          submenu.trigger.focus({ preventScroll: true });
          revealMenuItem(box.current!, submenu.trigger);
        }}
        onEnterSubmenu={cancelPendingHover}
        onRegisterBox={onRegisterBox}
      />
    )}
  </>;
}

export function Popup({ menu, close, isCurrent, ariaLabel, badges, liveItems }: {
  menu: MenuState; close: () => void; ariaLabel?: string; badges?: ReadonlyMap<string, ReactNode>;
  isCurrent?: () => boolean;
  liveItems?: LiveMenuItems;
}) {
  const boxes = useRef(new Set<HTMLDivElement>());
  const previousFocus = useRef<HTMLElement | null>(null);

  // Restore before invoking a command so the command can focus a canvas or field.
  // Outside clicks and focus changes dismiss directly and keep their own target.
  function closeFromMenu(item?: NonNullable<MenuItem>) {
    const target = menu.anchor ?? previousFocus.current;
    close();
    if (target?.isConnected) target.focus({ preventScroll: true });
    if (item?.action && (!isCurrent || isCurrent())) item.action();
  }

  useEffect(() => {
    const dismiss = (event: Event) => {
      const target = event.target as Node;
      for (const el of boxes.current) {
        if (el.contains(target)) return;
      }
      close();
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss, true);
    };
  }, [close]);

  const registerBox = useRef((el: HTMLDivElement) => {
    const active = document.activeElement;
    if (!boxes.current.size && active instanceof HTMLElement && !active.closest(".popup")) {
      previousFocus.current = active;
    }
    boxes.current.add(el);
    return () => { boxes.current.delete(el); };
  });

  return (
    <MenuPane
      ariaLabel={ariaLabel ?? menu.anchor?.getAttribute("aria-label") ?? menu.anchor?.textContent ?? undefined}
      items={menu.items}
      badges={badges}
      liveItems={liveItems}
      anchor={menu.anchor ? menu.anchor : menu}
      titlebar={menu.anchor?.closest(".titlebar") ?? null}
      align={menu.align}
      dismiss={close}
      onCloseAll={closeFromMenu}
      onCloseSelf={closeFromMenu}
      onRegisterBox={registerBox.current}
    />
  );
}

// The action row can wrap as the window, language or available commands change.
function trackDialogFooter(form: HTMLElement, footer: HTMLElement) {
  function revealField() {
    const field = document.activeElement;
    if (!(field instanceof HTMLElement) || field === form || !form.contains(field) || footer.contains(field)) return;
    const bounds = field.getBoundingClientRect();
    if (bounds.bottom > footer.getBoundingClientRect().top - 4 || bounds.top < form.getBoundingClientRect().top) {
      field.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }
  function measure() {
    form.style.setProperty("--dialog-footer-height", `${footer.offsetHeight}px`);
    revealField();
  }
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(footer);
  observer.observe(form);
  form.addEventListener("focusin", revealField);
  return () => {
    observer.disconnect();
    form.removeEventListener("focusin", revealField);
  };
}

export function Dialog({
  title, icon: TitleIcon, children, close, className = "", heading = true, closeDisabled = false, closeLabel, localShortcuts = false,
}: {
  title: string; icon?: LucideIcon; children: ReactNode; close: () => void; className?: string; heading?: boolean;
  closeDisabled?: boolean; closeLabel?: string; localShortcuts?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    element.showModal();
    // React runs autoFocus before a native dialog becomes focusable.
    const explicit = element.querySelector<HTMLElement>("[data-initial-focus]:not(:disabled)");
    // Keep first focus near the top. In long forms a focused field behind the
    // action bar would leave keyboard users editing something they cannot see.
    const form = element.querySelector<HTMLElement>(":scope > .dialog-form");
    const footer = form?.querySelector<HTMLElement>(":scope > .dialog-footer");
    const stopTracking = form && footer && !form.classList.contains("pp-fixed-form")
      ? trackDialogFooter(form, footer) : undefined;
    const candidate = form?.querySelector<HTMLElement>(
      ":is(input:not([type]), input[type=text], input[type=number], input[type=search], textarea):not(:disabled, [readonly], [hidden])",
    );
    const visible = form && candidate && candidate.offsetWidth > 0 &&
      candidate.getBoundingClientRect().bottom <= (footer?.getBoundingClientRect().top ?? form.getBoundingClientRect().bottom) - 4;
    const field = explicit ?? (visible ? candidate : null);
    field?.focus({ preventScroll: true });
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) field.select();
    return () => {
      stopTracking?.();
      element.close();
      if (previousFocus?.isConnected && (!document.activeElement || document.activeElement === document.body || element.contains(document.activeElement))) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);
  return <dialog ref={dialog} className={"dialog " + className} aria-labelledby={titleId}
    data-shortcuts-local={localShortcuts || undefined}
    onKeyDown={event => { if (event.key === "Escape" && event.repeat) event.preventDefault(); }}
    onCancel={(event) => { event.preventDefault(); close(); }}>
    {heading ? <div className="dialog-head"><h2 id={titleId}>{TitleIcon && <TitleIcon size={16} aria-hidden="true" />}{title}</h2>
      <IconButton icon={X} title={closeLabel ?? label("关闭对话框", "Close dialog")} disabled={closeDisabled} click={close} /></div> : <span id={titleId} hidden>{title}</span>}
    {children}
  </dialog>;
}


type SortTarget = { key: string; fraction: number };
type DragSession = { pointer: number; key: string; x: number; y: number; list: HTMLElement; moving: boolean };

export function usePointerSort(axis: "x" | "y", onDrop: (source: string, target: SortTarget) => void) {
  const [active, setActive] = useState<{ key: string; target?: string; fraction?: number }>();
  const session = useRef<DragSession | null>(null);
  const suppressClick = useRef(false);
  const latest = useRef(onDrop);
  latest.current = onDrop;
  const axisRef = useRef(axis);
  axisRef.current = axis;
  const detachRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    detachRef.current?.();
    detachRef.current = null;
    session.current = null;
  }, []);

  function attachListeners() {
    if (detachRef.current) return;
    function targetAt(event: PointerEvent, list: HTMLElement): SortTarget | undefined {
      const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-sort-key]");
      const key = row?.dataset.sortKey;
      if (!row || !key || row.closest("[data-sort-list]") !== list) return;
      const rect = row.getBoundingClientRect();
      const fraction = axisRef.current === "x"
        ? (event.clientX - rect.left) / rect.width
        : (event.clientY - rect.top) / rect.height;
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
      if (axisRef.current === "x" && event.clientY >= bounds.top && event.clientY <= bounds.bottom) {
        if (event.clientX > bounds.right - 14) drag.list.scrollLeft += 14;
        if (event.clientX < bounds.left + 14) drag.list.scrollLeft -= 14;
      }
      if (axisRef.current === "y" && event.clientX >= bounds.left && event.clientX <= bounds.right) {
        if (event.clientY > bounds.bottom - 14) drag.list.scrollTop += 14;
        if (event.clientY < bounds.top + 14) drag.list.scrollTop -= 14;
      }
      const hit = targetAt(event, drag.list);
      const target = hit?.key;
      const fraction = axisRef.current === "y" && hit ? hit.fraction : undefined;
      setActive((current) => current?.key === drag.key && current.target === target && current.fraction === fraction
        ? current : { key: drag.key, target, fraction });
    }
    function finish(event: PointerEvent) {
      const drag = session.current;
      if (!drag || event.pointerId !== drag.pointer) return;
      session.current = null;
      detachRef.current?.();
      detachRef.current = null;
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
    detachRef.current = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }

  return {
    active,
    start(event: ReactPointerEvent<HTMLElement>, key: string) {
      if (event.button !== 0 || session.current) return;
      const list = event.currentTarget.closest<HTMLElement>("[data-sort-list]");
      if (list) {
        session.current = { pointer: event.pointerId, key, list, x: event.clientX, y: event.clientY, moving: false };
        attachListeners();
      }
    },
    guardClick(event: MouseEvent<HTMLElement>) {
      if (!suppressClick.current) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEventHandler, RefObject, WheelEvent, MouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { Check, ChevronRight, Search, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { TEMPLATE_SIZE } from "./core/canvasSize";
import { getLocale } from "./core/i18n";
import { settleToolbarMotion } from "./components/ui/useToolbarMotion";
import { finishPanelEntrance, usePopupPresence } from "./components/ui/anchoredPanel";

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
  | { active?: never; popup: "dialog"; expanded: boolean }
  | { active?: never; popup: "menu"; expanded?: boolean }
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

// Keep the closing buttons for the fade, but never reuse them for another
// command snapshot (e.g. the same row bound to a different frame). Native
// click then requires a press and release on the same menu's button.
function useMenuPresence<T>(menu: T | null) {
  const [opening, setOpening] = useState({ menu, key: 0 });
  if (opening.menu !== menu) setOpening({ menu, key: opening.key + 1 });
  const { ref, displayed, closing } = usePopupPresence(menu === null ? null : opening);
  return { ref, displayed: displayed?.menu, key: displayed?.key, closing };
}

// Project the latest movement onto the near edge of the open child. Moving
// vertically between rows or back away from the child keeps the normal delay.
function headingToSubmenu(child: HTMLElement | null, from: MenuPoint | null, to: MenuPoint) {
  if (!child || !from || from.x === to.x) return false;
  const rect = child.getBoundingClientRect();
  const edge = child.dataset.side === "left" ? rect.right : rect.left;
  const distance = (edge - from.x) / (to.x - from.x);
  if (distance < 1) return false;
  const y = from.y + (to.y - from.y) * distance;
  return y >= rect.top && y <= rect.bottom;
}

// Keep keyboard navigation local to the menu, even over a scrollable workspace.
function revealMenuItem(pane: HTMLElement, button: HTMLElement) {
  const top = button.offsetTop;
  const bottom = top + button.offsetHeight;
  if (top < pane.scrollTop) pane.scrollTop = top;
  else if (bottom > pane.scrollTop + pane.clientHeight) pane.scrollTop = bottom - pane.clientHeight;
}

function positionMenu(pane: HTMLElement, anchor: HTMLElement | MenuPoint, titlebar: Element | null,
  nested: boolean, align?: MenuState["align"]) {
  // Recent project actions can open by button or by coordinates inside Home.
  finishPanelEntrance(pane.closest("dialog"), "pp-dialog-in");
  const margin = 6;
  // Never move a titlebar menu (including a nested pane) over a hover target.
  const minY = titlebar ? Math.ceil(titlebar.getBoundingClientRect().bottom) : margin;
  pane.style.maxHeight = titlebar ? Math.max(0, innerHeight - minY - margin) + "px" : "";
  const width = pane.offsetWidth;
  const height = pane.offsetHeight;
  let x: number, y: number;
  let side: "top" | "bottom" | "left" | "right" = "bottom";
  if (anchor instanceof HTMLElement) {
    settleToolbarMotion(anchor);
    const slot = anchor.closest(".rail .tool-family");
    const rail = slot?.closest(".rail");
    if (slot && rail) {
      // A keyboard shortcut can open a group before the rail has entered the workspace.
      finishPanelEntrance(rail, "pp-rail-enter");
      // Both the tool and its corner keep their own focus, but share the same flyout origin.
      const bounds = rail.getBoundingClientRect();
      const button = slot.getBoundingClientRect();
      side = "right";
      x = bounds.right + margin;
      y = Math.max(bounds.top, button.top + (button.height - height) / 2);
    } else if (nested) {
      // Fixed sibling panes share layout coordinates even while the parent slides in.
      const parent = anchor.closest<HTMLElement>(".popup")!;
      const left = parent.offsetLeft, right = left + parent.offsetWidth;
      side = right + 4 + width + margin > innerWidth && left > innerWidth - right ? "left" : "right";
      x = side === "left" ? left - width - 4 : right + 4;
      y = parent.offsetTop + parent.clientTop + anchor.offsetTop - parent.scrollTop - 6;
    } else {
      const rect = anchor.getBoundingClientRect();
      x = align === "right" ? rect.right - width : rect.left;
      y = rect.bottom + 3;
      if (!titlebar && y + height + margin > innerHeight && rect.top - 3 > innerHeight - rect.bottom) {
        side = "top";
        y = rect.top - 3 - height;
      }
    }
  } else {
    ({ x, y } = anchor);
    if (y + height / 2 > innerHeight - margin) side = "top";
  }
  pane.dataset.side = side;
  pane.style.left = Math.round(Math.max(margin, Math.min(x, innerWidth - width - margin))) + "px";
  pane.style.top = Math.round(Math.max(minY, Math.min(y, innerHeight - height - margin))) + "px";
  const focused = document.activeElement;
  if (focused instanceof HTMLButtonElement && pane.contains(focused)) revealMenuItem(pane, focused);
}

type LiveMenuItems = readonly (NonNullable<MenuItem> & { commandId: string })[];

function MenuPane({
  items: baseItems, anchor, titlebar, box, closing, nested = false, depth = 0, align, ariaLabel, badges, liveItems, onCloseAll, onCloseSelf, onRegisterBox, onEnterSubmenu, dismiss,
}: {
  box: RefObject<HTMLDivElement | null>;
  closing: boolean;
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
  const [submenu, setSubmenu] = useState<SubmenuState | null>(null);
  const hoverTimer = useRef<{ button: HTMLButtonElement; timer: number } | null>(null);
  const pointer = useRef<MenuPoint | null>(null);
  const hasBadges = !!badges;
  // The open menu owns focus and scroll. Live commands can arrive or expire independently.
  const items = liveItems?.length ? [...baseItems, null, ...liveItems] : baseItems;
  const child = useMenuPresence(submenu && items[submenu.index]?.children === submenu.items ? submenu : null);
  const branch = child.displayed;
  const focusedCommand = useRef<string | undefined>(undefined);

  function clearHoverTimer() {
    if (hoverTimer.current !== null) {
      window.clearTimeout(hoverTimer.current.timer);
      hoverTimer.current = null;
    }
  }

  function cancelPendingHover() {
    clearHoverTimer();
    onEnterSubmenu?.();
  }

  useLayoutEffect(() => {
    const id = focusedCommand.current;
    if (closing || !id || liveItems?.some(item => item.commandId === id)) return;
    focusedCommand.current = undefined;
    // A removed button loses focus to the body. Never activate its replacement.
    if (document.activeElement === document.body) box.current?.focus({ preventScroll: true });
  }, [liveItems, closing, box]);

  useLayoutEffect(() => {
    if (closing) return;
    const element = box.current!;
    const unregister = onRegisterBox(element);
    // The shared launcher also serves standalone buttons outside React menu state.
    const launcher = !nested && anchor instanceof HTMLElement && anchor.matches('[aria-haspopup="menu"]:not([aria-expanded])')
      ? anchor : null;
    launcher?.setAttribute("aria-expanded", "true");
    const reposition = () => {
      // Responsive titlebars can replace the trigger with a compact menu.
      if (anchor instanceof HTMLElement && !anchor.getClientRects().length) {
        if (!nested && document.activeElement?.closest(".popup")) {
          const replacement = anchor.hasAttribute("data-canvas-menu") ? ".canvas-more" : ".titlebar-menu-button";
          const target = document.querySelector<HTMLElement>(replacement)
            ?? document.querySelector<HTMLElement>(".titlebar-command");
          target?.focus({ preventScroll: true });
        }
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
      clearHoverTimer();
      launcher?.removeAttribute("aria-expanded");
      unregister();
      observer.disconnect();
      fields?.removeEventListener("scroll", dismissOnScroll);
      window.removeEventListener("resize", reposition);
    };
  }, [anchor, align, baseItems, nested, titlebar, hasBadges, onRegisterBox, dismiss, closing, box]);

  function openSubmenu(index: number, button: HTMLButtonElement, children: MenuItem[]) {
    clearHoverTimer();
    if (submenu?.trigger === button && submenu.items === children) return;
    setSubmenu({ index, trigger: button, items: children });
  }

  const hasLeadColumn = items.some((item) => item && (item.checked !== undefined || item.icon !== undefined));

  return <>
    <div
      className={"popup" + (nested ? " popup-sub" : titlebar ? " popup-titlebar" : "")}
      style={depth > 0 ? { zIndex: 32 + depth } : undefined}
      ref={box}
      inert={closing}
      aria-hidden={closing || undefined}
      role="menu" aria-label={ariaLabel}
      tabIndex={-1}
      onMouseEnter={() => { onEnterSubmenu?.(); }}
      onMouseMove={(event) => {
        // Keyboard scrolling can fire mouseenter under a stationary pointer.
        // Only actual movement should switch the highlighted command.
        onEnterSubmenu?.();
        const from = pointer.current;
        const to = { x: event.clientX, y: event.clientY };
        pointer.current = to;
        const button = (event.target as Element).closest<HTMLButtonElement>("button[data-menu-idx]");
        if (!button || (submenu && event.buttons)) {
          clearHoverTimer();
          return;
        }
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
          if (hoverTimer.current?.button === button && !headingToSubmenu(child.ref.current, from, to)) return;
          clearHoverTimer();
          const timer = window.setTimeout(() => {
            hoverTimer.current = null;
            activate();
          }, 150);
          hoverTimer.current = { button, timer };
        } else activate();
      }}
      onMouseLeave={() => {
        pointer.current = null;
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
          role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
          aria-checked={item.checked}
          aria-description={item.description}
          data-tip={item.description}
          aria-haspopup={item.children?.length ? "menu" : undefined}
          aria-expanded={item.children?.length ? submenu?.index === i : undefined}
          disabled={item.disabled}
          onMouseDown={(event) => {
            // A press cancelled by dragging back must leave Enter in the child.
            cancelPendingHover();
            if (submenu || item.children?.length) event.preventDefault();
          }}
          onClick={(event) => {
            if (closing) return;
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
    {branch && (
      <MenuPane
        key={child.key}
        box={child.ref}
        closing={closing || child.closing}
        items={branch.items}
        anchor={branch.trigger}
        nested
        depth={depth + 1}
        titlebar={titlebar}
        ariaLabel={items[branch.index]?.text}
        dismiss={dismiss}
        onCloseAll={onCloseAll}
        onCloseSelf={() => {
          clearHoverTimer();
          setSubmenu(null);
          branch.trigger.focus({ preventScroll: true });
          revealMenuItem(box.current!, branch.trigger);
        }}
        onEnterSubmenu={cancelPendingHover}
        onRegisterBox={onRegisterBox}
      />
    )}
  </>;
}

export function Popup({ menu: current, close, isCurrent, ariaLabel, badges, liveItems }: {
  menu: MenuState | null; close: () => void; ariaLabel?: string; badges?: ReadonlyMap<string, ReactNode>;
  isCurrent?: () => boolean;
  liveItems?: LiveMenuItems;
}) {
  const boxes = useRef(new Set<HTMLDivElement>());
  const previousFocus = useRef<HTMLElement | null>(null);
  const { ref, displayed: menu, closing, key } = useMenuPresence(current);

  // Restore before invoking a command so the command can focus a canvas or field.
  // Outside clicks and focus changes dismiss directly and keep their own target.
  function closeFromMenu(item?: NonNullable<MenuItem>) {
    if (!current) return;
    const target = current.anchor ?? previousFocus.current;
    close();
    if (target?.isConnected) target.focus({ preventScroll: true });
    if (item?.action && (!isCurrent || isCurrent())) item.action();
  }

  useEffect(() => {
    if (!current) return;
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
  }, [close, current]);

  const registerBox = useRef((el: HTMLDivElement) => {
    const active = document.activeElement;
    if (!boxes.current.size && active instanceof HTMLElement && !active.closest(".popup")) {
      previousFocus.current = active;
    }
    boxes.current.add(el);
    return () => { boxes.current.delete(el); };
  });

  if (!menu) return null;
  return (
    <MenuPane
      key={key}
      box={ref}
      closing={closing}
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

const dialogOrigins = new Map<HTMLDialogElement, HTMLElement | null>();

function activeControl() {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

// A loading dialog may be replaced underneath another confirmation.
// Pass its opener on before the old focus target is disconnected.
function passDialogFocus(element: HTMLElement, origin: HTMLElement | null) {
  for (const [open, target] of dialogOrigins) {
    if (target && element.contains(target)) dialogOrigins.set(open, origin);
  }
}

export function focusOverlayInput(input: HTMLInputElement) {
  // A non-native palette can finish loading behind a native confirmation.
  // Let the last dialog to close focus its input, then return to the opener.
  const covering = dialogOrigins.keys().next().value;
  const origin = covering ? dialogOrigins.get(covering) ?? null : activeControl();
  if (covering) dialogOrigins.set(covering, input);
  else input.focus({ preventScroll: true });
  return () => {
    passDialogFocus(input, origin);
    if (origin?.isConnected) origin.focus({ preventScroll: true });
  };
}

function guardDialogEscape(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  // Cancelling a child edit can blur the field. A held key then targets body,
  // bypassing the dialog's React handlers and sending a native cancel.
  const target = event.target === document.body ? document.elementFromPoint(0, 0) : event.target;
  const dialog = target instanceof Element && target.closest<HTMLDialogElement>("dialog[open]");
  if (!dialog || !dialogOrigins.has(dialog)) return;
  if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  requestAnimationFrame(() => {
    if (dialog.open && document.activeElement === document.body && document.hasFocus()) {
      dialog.focus({ preventScroll: true });
    }
  });
}

export function Dialog({
  title, icon: TitleIcon, children, close, className = "", heading = true, closeDisabled = false,
  cancelDisabled = closeDisabled, closeLabel, localShortcuts = false,
}: {
  title: string; icon?: LucideIcon; children: ReactNode; close: () => void; className?: string; heading?: boolean;
  closeDisabled?: boolean; cancelDisabled?: boolean; closeLabel?: string; localShortcuts?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    const origin = activeControl();
    element.showModal();
    dialogOrigins.set(element, origin);
    if (dialogOrigins.size === 1) document.addEventListener("keydown", guardDialogEscape, true);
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
      const previousFocus = dialogOrigins.get(element) ?? null;
      dialogOrigins.delete(element);
      if (!dialogOrigins.size) document.removeEventListener("keydown", guardDialogEscape, true);
      passDialogFocus(element, previousFocus);
      element.close();
      if (previousFocus?.isConnected && (!document.activeElement || document.activeElement === document.body || element.contains(document.activeElement))) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);
  // A repeated platform close request can deliver a non-cancelable cancel
  // event. Block it at the native dialog, even when a disabled button lost focus.
  return <dialog ref={dialog} className={"dialog " + className} aria-labelledby={titleId}
    closedby={cancelDisabled ? "none" : undefined}
    data-shortcuts-local={localShortcuts || undefined}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      // Native search fields clear their current query on the first Escape.
      if (event.target instanceof HTMLInputElement && event.target.type === "search" && event.target.value) return;
      // A close handler can go back one step. Repeated native cancel requests
      // can force-close the whole dialog even when that handler kept it open.
      event.preventDefault();
      if (!event.repeat && !cancelDisabled) close();
    }}
    onCancel={(event) => { event.preventDefault(); if (!cancelDisabled) close(); }}>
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
    let lastMove: PointerEvent | undefined;
    let resize: ResizeObserver | undefined;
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
    function refresh(event?: Event) {
      const drag = session.current;
      if (!drag?.moving || !lastMove) return;
      if (event?.type === "scroll" && event.target instanceof Node && !event.target.contains(drag.list)) return;
      // Re-hit the stationary pointer without triggering another edge scroll.
      const hit = targetAt(lastMove, drag.list);
      const target = hit?.key;
      const fraction = axisRef.current === "y" ? hit?.fraction : undefined;
      // A resize can reveal the end of a subtree without changing the hit row.
      const moved = event?.type === "pointermove";
      setActive((current) => moved && current?.key === drag.key && current.target === target && current.fraction === fraction
        ? current : { key: drag.key, target, fraction });
    }
    function move(event: PointerEvent) {
      const drag = session.current;
      if (!drag || event.pointerId !== drag.pointer) return;
      if (!drag.moving) {
        if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
        drag.moving = true;
        drag.list.setPointerCapture(event.pointerId);
        resize = new ResizeObserver(() => refresh());
        resize.observe(drag.list);
      }
      lastMove = event;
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
      refresh(event);
    }
    function finish(event?: PointerEvent) {
      const drag = session.current;
      if (!drag || (event && event.pointerId !== drag.pointer)) return;
      session.current = null;
      detachRef.current?.();
      detachRef.current = null;
      if (!drag.moving) return;
      const target = event?.type === "pointerup" ? targetAt(event, drag.list) : undefined;
      if (drag.list.hasPointerCapture(drag.pointer)) drag.list.releasePointerCapture(drag.pointer);
      // Escape can precede the corresponding click by an arbitrary amount of time.
      suppressClick.current = true;
      drag.list.addEventListener("pointerdown", () => { suppressClick.current = false; }, { capture: true, once: true });
      setActive(undefined);
      if (target && target.key !== drag.key) latest.current(drag.key, target);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || !session.current?.moving) return;
      event.preventDefault();
      event.stopPropagation();
      finish();
    }
    window.addEventListener("keydown", escape, true);
    window.addEventListener("scroll", refresh, true);
    window.addEventListener("resize", refresh);
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    detachRef.current = () => {
      resize?.disconnect();
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("scroll", refresh, true);
      window.removeEventListener("resize", refresh);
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
      if (!suppressClick.current || event.detail === 0) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Cpu, Download, History, Menu, Minimize2, Moon, PanelLeftOpen, Redo2, RefreshCw, Search, Sun, Undo2 } from "lucide-react";
import { getLocale, t } from "../core/i18n";
import { trackSubscription } from "../app/subscription";
import { recordDiagnostic } from "../core/diagnostics";
import {
  isInteractiveDragTarget,
  shouldCollapseMenuBar,
  shouldDoubleClickMaximize,
  shouldReserveTrafficLightSpace,
  shouldShowWindowControls,
} from "../core/windowState";
import type { DesktopPlatform } from "../core/windowState";
import type { ShortcutId } from "../shortcuts";
import { IconButton, label, syncProfilesLabel } from "../ui";
import type { MenuItem, OpenMenu } from "../ui";

type MaxButtonState = { hover: boolean; active: boolean };

export type TitleBarProps = {
  runtime: boolean;
  platform: DesktopPlatform;
  focused: boolean;
  maximized: boolean;
  fullscreen: boolean;
  focusMode: boolean;
  menus: ReadonlyArray<readonly [string, MenuItem[]]>;
  expandedMenu?: string;
  welcomeRef: RefObject<HTMLButtonElement | null>;
  onShowWelcome: (anchor: HTMLElement) => void;
  onShowMenu: OpenMenu;
  onHoverMenu: (anchor: HTMLElement, items: MenuItem[]) => void;
  onOpenCommandPalette: () => void;
  onExitFocus: () => void;
  canUndo: boolean;
  canRedo: boolean;
  historyRef: RefObject<HTMLButtonElement | null>;
  historyOpen: boolean;
  hubOpen: boolean;
  syncMode: "empty" | "running" | "error" | "synced" | "pending";
  syncTitle: string;
  canSync: boolean;
  noDoc: boolean;
  resolvedTheme: "dark" | "light";
  appVersion: string;
  hasUpdate: boolean;
  updateVersion?: string;
  shortcutTitle: (text: string, id: ShortcutId) => string;
  commandShortcut: string;
  focusShortcut: string;
  overlayBlocked: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onToggleHistory: () => void;
  onToggleTheme: (anchor?: HTMLElement | null) => void;
  onOpenUpdate: () => void;
  onToggleHub: () => void;
  onOpenAgent: () => void;
  agentCount: number;
  agentReadOnly: boolean;
  onSync: () => void;
  onExport: () => void;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
};

/** Integrated custom titlebar supporting Windows Win32 framing, Win11 Snap Layouts, and macOS Overlay. */
export function TitleBar(props: TitleBarProps) {
  const {
    runtime,
    platform,
    focused,
    maximized,
    fullscreen,
    focusMode,
    menus,
    welcomeRef,
    overlayBlocked,
  } = props;

  const headerRef = useRef<HTMLElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  const maxButtonRef = useRef<HTMLButtonElement>(null);
  const [collapsedMenus, setCollapsedMenus] = useState(() =>
    typeof window !== "undefined" ? shouldCollapseMenuBar(window.innerWidth) : false,
  );
  const [maxButtonState, setMaxButtonState] = useState<MaxButtonState>({ hover: false, active: false });

  const reserveTrafficLights = shouldReserveTrafficLightSpace(runtime, platform, fullscreen);
  const showWindowControls = shouldShowWindowControls(runtime, platform);
  const locale = getLocale();
  const agentTitle = props.agentCount
    ? label(`Agent 正在 ${props.agentCount} 个标签作画`, `Agent drawing in ${props.agentCount} tab(s)`)
    : props.agentReadOnly ? label("Agent 只读模式", "Agent is read-only")
    : label("Agent 作画与连接设置", "Agent drawing and connection settings");
  const displayCommandShortcut = platform === "macos"
    ? props.commandShortcut.replace(/Ctrl\+/gi, "⌘")
    : props.commandShortcut;

  useEffect(() => {
    const element = headerRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    // Recheck the full menu after the space available for its labels changes.
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? window.innerWidth;
      const next = shouldCollapseMenuBar(width);
      setCollapsedMenus((previous) => (previous === next ? previous : next));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [locale, focusMode, props.focusShortcut, props.agentCount, props.hasUpdate, props.appVersion]);

  // Listen for Win11 native HTMAXBUTTON hover/active feedback emitted by the transparent overlay HWND.
  useEffect(() => {
    if (!runtime || platform !== "windows") return;
    let active = true;
    const unlistenPromise = getCurrentWindow().listen<MaxButtonState>("pixelpen://max-button-state", ({ payload }) => {
      if (!active) return;
      setMaxButtonState({ hover: Boolean(payload?.hover), active: Boolean(payload?.active) });
    });
    const release = trackSubscription("titlebar.maxButton", unlistenPromise);
    return () => {
      active = false;
      release();
    };
  }, [runtime, platform]);

  // Measure the actual labels before positioning the native Windows snap target.
  // A locale or shortcut change can move a button without resizing it.
  useLayoutEffect(() => {
    const header = headerRef.current;
    const right = rightRef.current;
    if (!header || !right) return;
    const layout = () => {
      const edge = header.getBoundingClientRect().right;
      header.removeAttribute("data-tight");
      if (right.getBoundingClientRect().right > edge) {
        header.dataset.tight = "labels";
        if (right.getBoundingClientRect().right > edge) {
          header.dataset.tight = "all";
          // Large system fonts may still crowd the window controls above the normal breakpoint.
          if (!collapsedMenus && right.getBoundingClientRect().right > edge) setCollapsedMenus(true);
        }
      }
      if (!runtime || platform !== "windows") return;
      const button = maxButtonRef.current;
      if (!button || overlayBlocked || fullscreen) {
        setMaxButtonState((state) => state.hover || state.active ? { hover: false, active: false } : state);
        void invoke("set_snap_overlay_rect", { rect: null }).catch(error => recordDiagnostic("titlebar.hideSnap", error, null));
        return;
      }
      const box = button.getBoundingClientRect();
      const rect = box.width > 0 && box.height > 0 && box.left >= 0 && box.right <= edge
        ? { x: box.left, y: box.top, width: box.width, height: box.height }
        : null;
      void invoke("set_snap_overlay_rect", { rect }).catch(error => recordDiagnostic("titlebar.snapRect", error, null));
    };

    layout();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(layout) : null;
    observer?.observe(header);
    if (maxButtonRef.current) observer?.observe(maxButtonRef.current);
    const nav = header.querySelector(".titlebar-nav");
    if (nav) observer?.observe(nav);
    window.addEventListener("resize", layout);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", layout);
    };
  }, [runtime, platform, overlayBlocked, fullscreen, collapsedMenus, focusMode, maximized,
    locale, props.focusShortcut, props.agentCount, props.hasUpdate, props.appVersion]);

  useEffect(() => {
    if (!runtime || platform !== "windows") return;
    return () => {
      void invoke("set_snap_overlay_rect", { rect: null }).catch(error => recordDiagnostic("titlebar.clearSnap", error, null));
    };
  }, [runtime, platform]);

  function handleMouseDown(event: ReactMouseEvent<HTMLElement>) {
    if (!runtime || event.button !== 0 || isInteractiveDragTarget(event.target)) return;
    if (event.detail === 2) {
      if (shouldDoubleClickMaximize(runtime, platform)) {
        event.preventDefault();
        window.getSelection()?.removeAllRanges();
        props.onToggleMaximize();
      }
      return;
    }
    if (event.detail === 1) {
      event.preventDefault();
      window.getSelection()?.removeAllRanges();
      void getCurrentWindow().startDragging().catch(error => recordDiagnostic("titlebar.drag", error, null));
    }
  }

  const collapsedMenuItems: MenuItem[] = menus.map(([text, items]) => ({
    text,
    children: items,
  }));

  return (
    <header
      ref={headerRef}
      className={"titlebar" + (focused ? "" : " unfocused") + (reserveTrafficLights ? " mac-inset" : "")}
      onMouseDown={handleMouseDown}
    >
      <div className="titlebar-wave-fx" aria-hidden="true">
        <span className="titlebar-wave-origin" />
        <span className="titlebar-wave-sweep" />
        <span className="titlebar-wave-edge" />
      </div>
      <div className="titlebar-left">
        {reserveTrafficLights && <div className="titlebar-traffic-spacer" aria-hidden="true" />}

        <div className="titlebar-brand-group">
          <button
            type="button"
            className="titlebar-brand"
            ref={welcomeRef}
            data-titlebar-menu="welcome"
            aria-haspopup={props.noDoc || props.expandedMenu === "welcome" ? "menu" : "dialog"}
            aria-expanded={props.noDoc || props.expandedMenu === "welcome" ? props.expandedMenu === "welcome" : undefined}
            aria-label={props.noDoc ? t("document.recent") : label("主页", "Home")}
            data-tip={props.noDoc ? t("document.recent") : label("主页", "Home")}
            onClick={(event) => props.onShowWelcome(event.currentTarget)}
          >
            <img src="/pixelpen.png" alt="" />
            <strong>PixelPen</strong>
          </button>
          {props.hasUpdate ? (
            <button
              type="button"
              className="titlebar-version-pill mono has-update"
              aria-label={label(`发现新版本 v${props.updateVersion ?? ""}，点击更新`, `Update v${props.updateVersion ?? ""} available`)}
              data-tip={label(`有新版本 v${props.updateVersion ?? ""} · 点击查看`, `Update v${props.updateVersion ?? ""} available`)}
              onClick={props.onOpenUpdate}
            >
              <span>v{props.appVersion}</span>
              <i className="titlebar-update-dot" aria-hidden="true" />
            </button>
          ) : (
            <span
              className="titlebar-version-pill mono"
              aria-label={label(`当前版本 v${props.appVersion}`, `Version v${props.appVersion}`)}
            >
              <span>v{props.appVersion}</span>
            </span>
          )}
        </div>

        <span className="separator titlebar-sep" aria-hidden="true" />

        {collapsedMenus ? (
          <button
            type="button"
            className="titlebar-menu-button"
            data-tour="main-menu"
            data-titlebar-menu="compact"
            aria-haspopup="menu"
            aria-expanded={props.expandedMenu === "compact"}
            aria-label={t("titlebar.mainMenu")}
            data-tip={t("titlebar.mainMenu")}
            onClick={(event) => props.onShowMenu(event.currentTarget, collapsedMenuItems)}
          >
            <Menu size={15} aria-hidden="true" />
          </button>
        ) : (
          <nav className="titlebar-nav" data-tour="main-menu" aria-label={t("titlebar.mainMenu")}>
            {menus.map(([text, items]) => (
              <button
                key={text}
                type="button"
                data-titlebar-menu={text}
                aria-haspopup="menu"
                aria-expanded={props.expandedMenu === text}
                onClick={(event) => props.onShowMenu(event.currentTarget, items, "titlebar")}
                onMouseEnter={(event) => props.onHoverMenu(event.currentTarget, items)}
              >
                {text}
              </button>
            ))}
          </nav>
        )}
      </div>

      <div className="titlebar-center">
        <button
          type="button"
          className="titlebar-command"
          aria-label={props.shortcutTitle(t("palette.title"), "commandPalette")}
          data-tip={props.shortcutTitle(t("palette.title"), "commandPalette")}
          onClick={props.onOpenCommandPalette}
        >
          <Search size={13} aria-hidden="true" />
          <span className="titlebar-command-label">{t("titlebar.commandHint")}</span>
          {displayCommandShortcut && <kbd className="mono">{displayCommandShortcut}</kbd>}
        </button>
      </div>

      <div className="titlebar-right" ref={rightRef}>
        {focusMode && (
          <button
            type="button"
            className="titlebar-focus-pill" aria-label={t("titlebar.exitFocus")}
            data-tip={props.shortcutTitle(t("titlebar.exitFocus"), "focus")}
            onClick={props.onExitFocus}
          >
            <Minimize2 size={12} aria-hidden="true" />
            <span>{t("titlebar.exitFocus")}{props.focusShortcut ? ` (${props.focusShortcut})` : ""}</span>
          </button>
        )}

        <div className="top-actions">
          <IconButton
            icon={Undo2}
            title={props.shortcutTitle(t("edit.undo"), "undo")}
            click={props.onUndo}
            disabled={!props.canUndo}
            className="undo-button"
          />
          <IconButton
            icon={Redo2}
            title={props.shortcutTitle(t("edit.redo"), "redo")}
            click={props.onRedo}
            disabled={!props.canRedo}
            className="redo-button"
          />
          <button type="button" ref={props.historyRef} className="icon-button history-button"
            aria-label={t("history.title")} data-tip={t("history.title")}
            aria-haspopup="dialog" aria-expanded={props.historyOpen}
            onClick={props.onToggleHistory} disabled={props.noDoc}>
            <History aria-hidden />
          </button>
          <span className="separator optional-compact-action" aria-hidden="true" />
          <button
            type="button"
            className={`icon-button theme-toggle-btn optional-compact-action is-${props.resolvedTheme}`}
            aria-label={props.resolvedTheme === "dark"
              ? label("切换浅色主题", "Switch to Light Theme")
              : label("切换深色主题", "Switch to Dark Theme")}
            data-tip={props.resolvedTheme === "dark"
              ? label("切换浅色主题", "Switch to Light Theme")
              : label("切换深色主题", "Switch to Dark Theme")}
            onClick={(event) => props.onToggleTheme(event.currentTarget)}
          >
            <span className="theme-toggle-icons" aria-hidden="true">
              <Sun className="theme-toggle-sun" />
              <Moon className="theme-toggle-moon" />
            </span>
          </button>
          <IconButton
            icon={PanelLeftOpen}
            title={props.shortcutTitle(t("workspace.title"), "projectHub")}
            active={props.hubOpen}
            tourId="project-hub"
            click={props.onToggleHub}
          />
          <IconButton
            icon={RefreshCw}
            title={syncProfilesLabel() + " · " + props.syncTitle}
            className={"sync-button sync-" + props.syncMode}
            click={props.onSync}
            disabled={!props.canSync}
          >
            <i aria-hidden />
          </IconButton>
          {runtime && <button type="button" className="secondary agent-button" data-tip={agentTitle}
            aria-label={agentTitle} aria-haspopup="dialog" data-active={props.agentCount > 0 || undefined}
            onClick={props.onOpenAgent}>
            <Cpu aria-hidden="true" /><span>Agent{props.agentCount ? ` · ${props.agentCount}` : ""}</span>
          </button>}
          <button
            type="button"
            className="primary export-button"
            data-tour="export-btn"
            data-tip={props.shortcutTitle(label("导出与引擎预设", "Export and engine profiles"), "export")}
            aria-label={label("导出与引擎预设", "Export and engine profiles")}
            onClick={props.onExport}
            disabled={props.noDoc}
          >
            <Download size={14} aria-hidden="true" />
            <span>{label("导出", "Export")}</span>
          </button>
        </div>

        {showWindowControls && (
          <div className="window-controls" data-no-drag>
            <span className="separator window-controls-sep" aria-hidden="true" />
            <button
              type="button"
              className="win-control"
              aria-label={t("window.minimize")}
              title={t("window.minimize")}
              onClick={props.onMinimize}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 6h7" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" fill="none" />
              </svg>
            </button>
            <button
              ref={maxButtonRef}
              type="button"
              className={
                "win-control"
                + (maxButtonState.hover ? " is-hovered" : "")
                + (maxButtonState.active ? " is-pressed" : "")
              }
              aria-label={maximized ? t("window.restore") : t("window.maximize")}
              title={maximized ? t("window.restore") : t("window.maximize")}
              onClick={props.onToggleMaximize}
            >
              {maximized ? (
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <rect x="2" y="3.75" width="6.25" height="6.25" rx="1.4" stroke="currentColor" strokeWidth="1.2" fill="none" />
                  <path
                    d="M4.25 3.75V3.1c0-.72.58-1.3 1.3-1.3h3.35c.72 0 1.3.58 1.3 1.3v3.35c0 .72-.58 1.3-1.3 1.3h-.65"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    strokeLinecap="round"
                    fill="none"
                  />
                </svg>
              ) : (
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <rect x="2.25" y="2.25" width="7.5" height="7.5" rx="1.6" stroke="currentColor" strokeWidth="1.2" fill="none" />
                </svg>
              )}
            </button>
            <button
              type="button"
              className="win-control win-close"
              aria-label={t("window.close")}
              title={t("window.close")}
              onClick={props.onClose}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.75 2.75l6.5 6.5M9.25 2.75l-6.5 6.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" fill="none" />
              </svg>
            </button>
          </div>
        )}
      </div>
    </header>
  );
}

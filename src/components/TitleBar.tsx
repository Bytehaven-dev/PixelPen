import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Download, History, Menu, Minimize2, Moon, PanelLeftOpen, Redo2, RefreshCw, Search, Sun, Undo2 } from "lucide-react";
import { t } from "../core/i18n";
import {
  isInteractiveDragTarget,
  shouldCollapseMenuBar,
  shouldDoubleClickMaximize,
  shouldReserveTrafficLightSpace,
  shouldShowWindowControls,
} from "../core/windowState";
import type { DesktopPlatform } from "../core/windowState";
import type { ShortcutId } from "../shortcuts";
import { IconButton, label } from "../ui";
import type { MenuItem, OpenMenu } from "../ui";

type MaxButtonState = { hover: boolean; active: boolean };

export type TitleBarProps = {
  runtime: boolean;
  platform: DesktopPlatform;
  focused: boolean;
  maximized: boolean;
  fullscreen: boolean;
  focusMode: boolean;
  projectTitle: string;
  menus: ReadonlyArray<readonly [string, MenuItem[]]>;
  welcomeRef: RefObject<HTMLButtonElement | null>;
  onShowWelcome: (anchor: HTMLElement) => void;
  onShowMenu: OpenMenu;
  onOpenCommandPalette: () => void;
  onExitFocus: () => void;
  canUndo: boolean;
  canRedo: boolean;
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
  onToggleHistory: (anchor: HTMLElement) => void;
  onToggleTheme: (anchor?: HTMLElement | null) => void;
  onOpenUpdate: () => void;
  onToggleHub: () => void;
  onSync: () => void;
  onExport: () => void;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
};

/** Integrated 38px custom titlebar supporting Windows Win32 framing, Win11 Snap Layouts, and macOS Overlay. */
export function TitleBar(props: TitleBarProps) {
  const {
    runtime,
    platform,
    focused,
    maximized,
    fullscreen,
    focusMode,
    projectTitle,
    menus,
    welcomeRef,
    overlayBlocked,
  } = props;

  const headerRef = useRef<HTMLElement>(null);
  const maxButtonRef = useRef<HTMLButtonElement>(null);
  const [collapsedMenus, setCollapsedMenus] = useState(() =>
    typeof window !== "undefined" ? shouldCollapseMenuBar(window.innerWidth) : false,
  );
  const [maxButtonState, setMaxButtonState] = useState<MaxButtonState>({ hover: false, active: false });

  const reserveTrafficLights = shouldReserveTrafficLightSpace(runtime, platform, fullscreen);
  const showWindowControls = shouldShowWindowControls(runtime, platform);
  const displayCommandShortcut = platform === "macos"
    ? props.commandShortcut.replace(/Ctrl\+/gi, "⌘")
    : props.commandShortcut;

  useEffect(() => {
    const element = headerRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? window.innerWidth;
      const next = shouldCollapseMenuBar(width);
      setCollapsedMenus((previous) => (previous === next ? previous : next));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Listen for Win11 native HTMAXBUTTON hover/active feedback emitted by the transparent overlay HWND.
  useEffect(() => {
    if (!runtime || platform !== "windows") return;
    let active = true;
    const unlistenPromise = getCurrentWindow().listen<MaxButtonState>("pixelpen://max-button-state", ({ payload }) => {
      if (!active) return;
      setMaxButtonState({ hover: Boolean(payload?.hover), active: Boolean(payload?.active) });
    });
    return () => {
      active = false;
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [runtime, platform]);

  // Keep the Windows 11 HTMAXBUTTON overlay synchronized with the rendered Maximize button geometry.
  useLayoutEffect(() => {
    if (!runtime || platform !== "windows") return;

    const sendRect = () => {
      const button = maxButtonRef.current;
      if (!button || overlayBlocked || fullscreen) {
        setMaxButtonState({ hover: false, active: false });
        void invoke("set_snap_overlay_rect", { rect: null }).catch(() => {});
        return;
      }
      const box = button.getBoundingClientRect();
      const rect = box.width > 0 && box.height > 0
        ? { x: box.left, y: box.top, width: box.width, height: box.height }
        : null;
      void invoke("set_snap_overlay_rect", { rect }).catch(() => {});
    };

    sendRect();
    const button = maxButtonRef.current;
    const observer = button && typeof ResizeObserver !== "undefined" ? new ResizeObserver(sendRect) : null;
    if (button && observer) observer.observe(button);
    const header = headerRef.current;
    if (header && observer) observer.observe(header);
    window.addEventListener("resize", sendRect);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", sendRect);
    };
  }, [runtime, platform, overlayBlocked, fullscreen, collapsedMenus, focusMode, maximized]);

  useEffect(() => {
    if (!runtime || platform !== "windows") return;
    return () => {
      void invoke("set_snap_overlay_rect", { rect: null }).catch(() => {});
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
      void getCurrentWindow().startDragging().catch(() => {});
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
      {reserveTrafficLights && <div className="titlebar-traffic-spacer" aria-hidden="true" />}

      <div className="titlebar-brand-group">
        <button
          type="button"
          className="titlebar-brand"
          ref={welcomeRef}
          aria-haspopup="menu"
          aria-label={t("document.recent")}
          data-tip={t("document.recent")}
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
          aria-haspopup="menu"
          aria-label={t("titlebar.mainMenu")}
          data-tip={t("titlebar.mainMenu")}
          onClick={(event) => props.onShowMenu(event.currentTarget, collapsedMenuItems)}
        >
          <Menu size={15} aria-hidden="true" />
        </button>
      ) : (
        <nav className="titlebar-nav" aria-label={t("titlebar.mainMenu")}>
          {menus.map(([text, items]) => (
            <button
              key={text}
              type="button"
              aria-haspopup="menu"
              onClick={(event) => props.onShowMenu(event.currentTarget, items)}
            >
              {text}
            </button>
          ))}
        </nav>
      )}

      <div className="titlebar-center">
        <button
          type="button"
          className="titlebar-command"
          aria-label={props.shortcutTitle(t("palette.title"), "commandPalette")}
          data-tip={props.shortcutTitle(t("palette.title"), "commandPalette")}
          onClick={props.onOpenCommandPalette}
        >
          <Search size={13} aria-hidden="true" />
          <span className="titlebar-command-label">{projectTitle || t("titlebar.commandHint")}</span>
          {displayCommandShortcut && <kbd className="mono">{displayCommandShortcut}</kbd>}
        </button>
      </div>

      {focusMode && (
        <button
          type="button"
          className="titlebar-focus-pill"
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
          className="optional-compact-action"
        />
        <IconButton
          icon={Redo2}
          title={props.shortcutTitle(t("edit.redo"), "redo")}
          click={props.onRedo}
          disabled={!props.canRedo}
          className="optional-compact-action"
        />
        <IconButton
          icon={History}
          title={t("history.title")}
          active={props.historyOpen}
          click={(event) => props.onToggleHistory(event.currentTarget)}
          disabled={props.noDoc}
          className="optional-compact-action"
        />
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
          title={props.shortcutTitle(label("项目抽屉", "Project assets"), "projectHub")}
          active={props.hubOpen}
          click={props.onToggleHub}
        />
        <IconButton
          icon={RefreshCw}
          title={label("一键同步引擎 · ", "Sync engines · ") + props.syncTitle}
          className={"sync-button sync-" + props.syncMode}
          click={props.onSync}
          disabled={!props.canSync}
        >
          <i aria-hidden />
        </IconButton>
        <button
          type="button"
          className="primary export-button"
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
          <button
            type="button"
            className="win-control"
            aria-label={t("window.minimize")}
            title={t("window.minimize")}
            onClick={props.onMinimize}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M1 5h8" stroke="currentColor" strokeWidth="1" fill="none" />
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
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <rect x="1.5" y="3" width="5.5" height="5.5" stroke="currentColor" strokeWidth="1" fill="none" />
                <path d="M3.5 3V1.5h5v5H7" stroke="currentColor" strokeWidth="1" fill="none" />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <rect x="1.5" y="1.5" width="7" height="7" stroke="currentColor" strokeWidth="1" fill="none" />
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
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.1" fill="none" />
            </svg>
          </button>
        </div>
      )}
    </header>
  );
}

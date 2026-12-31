import { Component, createContext, lazy, Suspense, useContext, useLayoutEffect, useRef } from "react";
import type { ComponentProps, ContextType, ErrorInfo, FunctionComponent, ReactNode } from "react";
import { RescueContext } from "../app/rescueWorkspace";
import { recordDiagnostic } from "../core/diagnostics";
import { Dialog, label } from "../ui";

const LoadFailure = createContext<((error: Error) => void) | null>(null);

/** Resolve an unavailable chunk to a fallback. Only a mounted consumer may report it and enable retry. */
export function retryableLazy<T extends FunctionComponent<any>>(load: () => Promise<{ default: T }>) {
  function create() {
    let invalidated = false;
    return lazy<FunctionComponent<ComponentProps<T>>>(async () => {
      try { return await load(); }
      catch (cause) {
        const error = new Error("Could not load editor module", { cause });
        return { default: function Unavailable() {
          const report = useContext(LoadFailure);
          const reported = useRef(false);
          useLayoutEffect(() => {
            if (reported.current) return;
            reported.current = true;
            // React caches this type. A second consumer must not invalidate a successful retry.
            if (!invalidated) { invalidated = true; View = create(); }
            if (report) report(error);
            else recordDiagnostic("react.panel", error);
          }, [report]);
          return report ? null : <span role="alert">{label("无法加载此区域，请重新打开。", "Could not load this panel. Reopen it to retry.")}</span>;
        } };
      }
    });
  }
  let View = create();
  return function Deferred(props: ComponentProps<T>) { return <View {...props} />; };
}

type BoundaryProps = {
  children: ReactNode;
  name?: string;
  onError?: () => void;
  close?: () => void;
};

/** Keep the document, tab strip and save actions mounted if an editor pane fails. */
export class PanelBoundary extends Component<BoundaryProps> {
  static contextType = RescueContext;
  declare context: ContextType<typeof RescueContext>;
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    this.report(error, info.componentStack);
  }
  private loadFailed = (error: Error) => {
    this.setState({ failed: true });
    this.report(error);
  };
  private report(error: unknown, componentStack?: string | null) {
    // This catch may run before the parent layout effect for a newly selected tab.
    const id = this.context?.current?.workspace.current.activeTabId;
    recordDiagnostic(this.props.close ? "react.overlay" : "react.panel", error, id, componentStack);
    this.props.onError?.();
  }

  render() {
    if (!this.state.failed) return <LoadFailure.Provider value={this.loadFailed}>{this.props.children}</LoadFailure.Provider>;
    const { close } = this.props;
    if (close) return <Dialog title={label("暂时无法显示此窗口", "Could not display this window")} close={close}>
      <p className="confirm-message" role="alert">{label(
        "若重试后仍无法打开，请保存工程再重启 PixelPen。",
        "If retrying fails, save your work and restart PixelPen.",
      )}</p>
      <div className="dialog-footer">
        <button type="button" className="secondary" onClick={close}>{label("返回编辑器", "Return to editor")}</button>
        <button type="button" className="primary" onClick={() => this.setState({ failed: false })}>{label("重试", "Retry")}</button>
      </div>
    </Dialog>;
    return <div className="panel-fallback" role="alert">
      <strong>{this.props.name}</strong>
      <span>{label("此区域暂时无法显示。可先保存工程，再重试。", "This panel could not be displayed. Save your work and retry.")}</span>
      <button type="button" className="secondary" onClick={() => this.setState({ failed: false })}>
        {label("重新加载此区域", "Retry panel")}
      </button>
    </div>;
  }
}

export function OverlayBoundary({ children, close, fallback = null }: {
  children: ReactNode; close: () => void; fallback?: ReactNode;
}) {
  return <PanelBoundary close={close}><Suspense fallback={fallback}>{children}</Suspense></PanelBoundary>;
}

/** Keep the native modal barrier in place while the requested window is loading. */
export function ModalBoundary({ children, close, kind }: {
  children: ReactNode; close: () => void; kind: string;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const pending = useRef<HTMLDivElement>(null);
  const previous = useRef(kind);
  useLayoutEffect(() => {
    // "Other formats" can also switch directly when both modules are cached.
    const handoff = previous.current === "materialExport" && kind === "export";
    slot.current?.toggleAttribute("data-keep-backdrop", handoff || !!pending.current);
    pending.current?.toggleAttribute("data-keep-backdrop", handoff);
    previous.current = kind;
  }, [kind]);

  const title = label("正在加载…", "Loading…");
  if (kind === "none") {
    const status = <div className="app-overlay-loading" role="status">{title}</div>;
    return <OverlayBoundary key={kind} close={close} fallback={status}>{children}</OverlayBoundary>;
  }
  // No tab stops yet. Keep focus in the native dialog until a form takes over or Escape cancels.
  const loading = <div className="app-modal-slot" ref={pending} onKeyDown={event => {
    if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey) event.preventDefault();
  }}>
    <Dialog className="app-loading-dialog" title={title} heading={false} localShortcuts close={close}>
      <span role="status">{title}</span>
    </Dialog>
  </div>;
  return <div className="app-modal-slot" ref={slot}>
    <OverlayBoundary key={kind} close={close} fallback={loading}>{children}</OverlayBoundary>
  </div>;
}

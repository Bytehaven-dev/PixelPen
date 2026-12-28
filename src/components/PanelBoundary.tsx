import { Component, lazy, Suspense } from "react";
import type { ComponentProps, FunctionComponent, ReactNode } from "react";
import { Dialog, label } from "../ui";

class ModuleLoadError extends Error {
  readonly reset: () => void;

  constructor(cause: unknown, reset: () => void) {
    super("Could not load editor module", { cause });
    this.reset = reset;
  }
}

/** React.lazy caches a rejection. Invalidate just the failed type once the fallback has mounted. */
export function retryableLazy<T extends FunctionComponent<any>>(load: () => Promise<{ default: T }>) {
  function create() {
    return lazy(() => load().catch(cause => {
      throw new ModuleLoadError(cause, () => { View = create(); });
    }));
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
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) {
    if (error instanceof ModuleLoadError) error.reset();
    this.props.onError?.();
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const { close } = this.props;
    if (close) return <Dialog title={label("暂时无法显示此窗口", "Could not display this window")} close={close}>
      <p className="confirm-message" role="alert">{label(
        "可以重试或返回编辑器。如果仍然打不开，请先保存工程再重启 PixelPen。",
        "Retry or return to the editor. If the problem persists, save your work before restarting PixelPen.",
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

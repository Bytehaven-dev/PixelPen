import { Component } from "react";
import type { ReactNode } from "react";
import { label } from "../ui";

/** Keep the document, tab strip and save actions mounted if an editor pane fails. */
export class PanelBoundary extends Component<{ name: string; children: ReactNode; onError: () => void }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onError(); }

  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="panel-fallback" role="alert">
      <strong>{this.props.name}</strong>
      <span>{label("此区域暂时无法显示。可先保存工程，再重试。", "This panel could not be displayed. Save your work and retry.")}</span>
      <button type="button" className="secondary" onClick={() => this.setState({ failed: false })}>
        {label("重新加载此区域", "Retry panel")}
      </button>
    </div>;
  }
}

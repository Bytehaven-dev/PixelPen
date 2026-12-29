import { Component, createRef, useEffect, useRef, useState } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { relaunch } from "@tauri-apps/plugin-process";
import { RescueContext } from "../app/rescueWorkspace";
import type { RescueSource } from "../app/rescueWorkspace";
import { trackSubscription } from "../app/subscription";
import { recordDiagnostic } from "../core/diagnostics";
import { toUserMessage } from "../core/errorMessages";
import { rescueProjects, writeRescueCopy } from "../core/rescue";
import { PROJECT_EXTENSION } from "../core/types";
import type { DocTab } from "../core/workspace";
import { basename, chooseSave } from "../native";
import { label } from "../ui";
import { DiagnosticExport } from "./DiagnosticExport";

export class RootBoundary extends Component<{ children: ReactNode }> {
  private source = createRef<RescueSource>();
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    recordDiagnostic("react.root", error, this.source.current?.workspace.current.activeTabId, info.componentStack);
  }
  render() {
    return this.state.failed ? <RescueScreen source={this.source.current} />
      : <RescueContext.Provider value={this.source}>{this.props.children}</RescueContext.Provider>;
  }
}

type Exit = "restart" | "close";
function RescueScreen({ source }: { source: RescueSource | null }) {
  // Freeze references once. Late file jobs from the unmounted editor must not retarget a save.
  const [projects] = useState(() => source ? rescueProjects(source.workspace.current, source.committed) : []);
  const [status, setStatus] = useState(() => new Map<DocTab, string>());
  const [pending, setPending] = useState<DocTab>();
  const [confirm, setConfirm] = useState<Exit>();
  const [exiting, setExiting] = useState(false);
  const [warning, setWarning] = useState("");
  const busy = useRef(false);
  const leaving = useRef(false);
  const native = isTauri();
  useEffect(() => {
    if (!native) return;
    // The window API itself may be unavailable during an early startup failure.
    const registration = Promise.resolve().then(() => getCurrentWindow().onCloseRequested(event => {
      event.preventDefault();
      if (!busy.current) setConfirm("close");
    }));
    return trackSubscription("rescue.close", registration,
      () => setWarning(label("关闭窗口前，请先保存副本。", "Save your copies before closing the window.")));
  }, [native]);
  useEffect(() => {
    if (!projects.length) return;
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (!leaving.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", preventLoss);
    return () => window.removeEventListener("beforeunload", preventLoss);
  }, [projects]);

  async function save(tab: DocTab) {
    if (busy.current) return;
    busy.current = true;
    setPending(tab);
    setConfirm(undefined);
    const report = (text: string) => setStatus(previous => new Map(previous).set(tab, text));
    try {
      const name = typeof tab.doc.name === "string" ? tab.doc.name : "PixelPen";
      const selected = await chooseSave(name + label("-救援", "-rescued"), PROJECT_EXTENSION,
        label("将救援副本保存为新文件", "Save a rescue copy as a new file"), null);
      if (!selected.ok) {
        recordDiagnostic("rescue.chooseSave", selected.error, tab.id);
        report(toUserMessage(selected.error));
        return;
      }
      if (!selected.value) return;
      const saved = await writeRescueCopy(tab, selected.value, projects);
      if (!saved.ok) {
        recordDiagnostic("rescue.save", saved.error, tab.id);
        report(toUserMessage(saved.error));
        return;
      }
      report(saved.value ? label("已另存副本", "Copy saved")
        : label("请选择全新的文件名，避免覆盖原稿。", "Choose a new filename to protect existing files."));
    } catch (error) {
      recordDiagnostic("rescue.save", error, tab.id);
      report(label("未能保存。请换一个可写位置，以 .pxp 为扩展名重试。",
        "Save failed. Retry in a writable folder with a .pxp filename."));
    } finally {
      busy.current = false;
      setPending(undefined);
    }
  }

  async function leave(action: Exit) {
    if (busy.current) return;
    busy.current = true;
    leaving.current = true;
    setExiting(true);
    try {
      if (!native) window.location.reload();
      else if (action === "restart") await relaunch();
      else await getCurrentWindow().destroy();
    } catch (error) {
      recordDiagnostic("rescue.exit", error, null);
      setWarning(label("操作未完成，请先保存副本，再手动重启。", "Action failed. Save copies and restart manually."));
      setConfirm(undefined);
      setExiting(false);
      leaving.current = false;
      busy.current = false;
    }
  }

  function row(tab: DocTab, previous: boolean) {
    const name = typeof tab.doc.name === "string" && tab.doc.name ? tab.doc.name : label("未命名工程", "Untitled");
    const path = typeof tab.path === "string" ? tab.path : undefined;
    return <div className="pp-rescue-row">
      <div>
        <strong title={path}>{path ? basename(path) : name}</strong>
        <span>{previous ? label("上次成功显示的版本", "Last displayed version") : label("当前版本", "Current version")}
          {Number.isSafeInteger(tab.revision) && " · r" + tab.revision}</span>
        <span role="status">{pending === tab ? label("正在保存…", "Saving…") : status.get(tab)}</span>
      </div>
      <button type="button" className={previous ? "secondary" : "primary"} disabled={!native || !!pending || exiting}
        onClick={() => void save(tab)}>{label("另存副本…", "Save a copy…")}</button>
    </div>;
  }
  return <main className="pp-rescue">
    <section aria-labelledby="rescue-title">
      <div className="pp-rescue-brand" data-tauri-drag-region>PixelPen</div>
      <h1 id="rescue-title" role="alert">{label("编辑器遇到错误", "The editor encountered an error")}</h1>
      <p>{projects.length ? label(
        "请先逐个另存所需的工程。副本包含已提交的编辑，正在进行的笔画或预览可能未包含在内。",
        "Save each project you need. Copies include committed edits. Unfinished strokes or previews may be missing.")
        : label("当前没有可另存的工程。", "No in-memory projects are available to save.")}</p>
      <p>{label("重启后可在主页的“待恢复”中检查已有快照。", "After restarting, check Pending recovery on Home for existing snapshots.")}</p>
      {!!projects.length && !native && <p>{label("救援保存仅在桌面应用中可用。", "Rescue saving requires the desktop app.")}</p>}
      {projects.map(({ current, older }, index) => <div key={index} className="pp-rescue-project">
        {row(current, false)}
        {older && row(older, true)}
      </div>)}
      <DiagnosticExport />
      {warning && <p role="alert">{warning}</p>}
      {confirm ? <div className="pp-rescue-confirm">
        <p role="alert">{label("未另存的编辑可能丢失。确认已保存所需副本？", "Unsaved edits may be lost. Have you saved the copies you need?")}</p>
        <div className="pp-diagnostics-actions">
          <button type="button" className="secondary" autoFocus disabled={exiting} onClick={() => setConfirm(undefined)}>{label("返回", "Go back")}</button>
          <button type="button" className="danger" disabled={exiting} onClick={() => void leave(confirm)}>
            {confirm === "restart" ? label("确认重启", "Confirm restart") : label("确认退出", "Confirm exit")}
          </button>
        </div>
      </div> : <div className="pp-diagnostics-actions">
        <button type="button" className="secondary" disabled={!!pending} onClick={() => setConfirm("restart")}>{label("重启 PixelPen…", "Restart PixelPen…")}</button>
        {native && <button type="button" className="secondary" disabled={!!pending} onClick={() => setConfirm("close")}>{label("退出…", "Exit…")}</button>}
      </div>}
    </section>
  </main>;
}

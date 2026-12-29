import { useRef, useState } from "react";
import { downloadBlob } from "../Artwork";
import { diagnosticText, recordDiagnostic } from "../core/diagnostics";
import { label } from "../ui";
import "./diagnostics.css";

export function DiagnosticExport() {
  const [text, setText] = useState("");
  const [status, setStatus] = useState("");
  const preview = useRef<HTMLTextAreaElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus(label("已复制", "Copied"));
    } catch (error) {
      recordDiagnostic("diagnostics.clipboard", error, null);
      preview.current?.select();
      setStatus(label("请手动复制下方文字。", "Copy the selected text manually."));
    }
  }
  function download() {
    try {
      downloadBlob(new Blob([text], { type: "application/json" }), "PixelPen-" + Date.now() + ".json");
    } catch (error) {
      recordDiagnostic("diagnostics.download", error, null);
      setStatus(label("下载失败，可复制下方文字。", "Download failed. Copy the text below."));
    }
  }
  return <details className="pp-diagnostics" onToggle={event => {
    setText(event.currentTarget.open ? diagnosticText() : "");
    setStatus("");
  }}>
    <summary>{label("查看与导出编辑器诊断", "View and export editor diagnostics")}</summary>
    {text && <>
      <p>{label("仅包含本次运行的脱敏记录，不会自动上传。分享前请检查内容。",
        "Redacted records from this session stay local. Review them before sharing.")}</p>
      <div className="pp-diagnostics-actions">
        <button type="button" className="secondary" onClick={download}>{label("下载 JSON", "Download JSON")}</button>
        <button type="button" className="secondary" onClick={() => void copy()}>{label("复制诊断", "Copy diagnostics")}</button>
        <span role="status">{status}</span>
      </div>
      <textarea ref={preview} className="mono" aria-label={label("诊断记录", "Diagnostic records")} readOnly value={text} />
    </>}
  </details>;
}

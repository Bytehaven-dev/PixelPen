import { useRef } from "react";
import { Copy } from "lucide-react";
import { Dialog, label } from "../ui";

export function AgentCopyDialog({ text, shortcut, close }: { text: string; shortcut: string; close: () => void }) {
  const field = useRef<HTMLTextAreaElement>(null);
  return <Dialog title={label("手动复制", "Copy manually")} icon={Copy} close={close} className="pp-agent-copy">
    <div className="dialog-form">
      <label>{label(`剪贴板不可用，请按 ${shortcut} 复制全文。`, `Clipboard unavailable. Press ${shortcut} to copy all text.`)}
        <textarea ref={field} data-initial-focus readOnly spellCheck={false} value={text} />
      </label>
      <div className="dialog-footer">
        <button type="button" className="secondary" onClick={() => { field.current?.focus(); field.current?.select(); }}>
          {label("全选", "Select all")}
        </button>
        <button type="button" className="primary" onClick={close}>{label("完成", "Done")}</button>
      </div>
    </div>
  </Dialog>;
}

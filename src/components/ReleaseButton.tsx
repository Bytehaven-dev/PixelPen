import { useState } from "react";
import { ExternalLink } from "lucide-react";
import { label } from "../ui";

export type ReleaseOpener = (url?: string) => Promise<string | undefined>;

export function ReleaseButton({ open, url, text, disabled, className }: {
  open: ReleaseOpener; url?: string; text: string; disabled?: boolean; className: string;
}) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  async function launch() {
    setBusy(true);
    try { setError(await open(url)); }
    finally { setBusy(false); }
  }
  return <>
    {error && <p className="pp-release-error" role="alert">
      {label("无法打开发布页。", "Could not open the release page.")} {error}
    </p>}
    <button type="button" className={className} disabled={disabled || busy} onClick={launch}>
      <ExternalLink size={14} aria-hidden />{text}
    </button>
  </>;
}

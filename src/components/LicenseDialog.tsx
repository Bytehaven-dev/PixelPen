import { useEffect, useState } from "react";
import { FileText } from "lucide-react";
import { ReleaseButton } from "./ReleaseButton";
import type { ReleaseOpener } from "./ReleaseButton";
import notice from "../../NOTICE?raw";
import fflateLicense from "../../LICENSES/fflate-MIT.txt?raw";
import threeLicense from "../../LICENSES/three-MIT.txt?raw";
import reactLicense from "../../LICENSES/react-MIT.txt?raw";
import lucideLicense from "../../LICENSES/lucide-react.txt?raw";
import tauriLicense from "../../LICENSES/tauri-MIT.txt?raw";
import tauriPlugins from "../../LICENSES/tauri-plugins.spdx?raw";
import tslibLicense from "../../LICENSES/tslib.txt?raw";
import { OFFICIAL_RELEASES_BASE, releaseTagUrl } from "../core/updater";
import { recordDiagnostic } from "../core/diagnostics";
import { getLocale } from "../core/i18n";
import { Dialog, label } from "../ui";

// Local builds may share a version number with a release under a different license.
const releaseUrl = releaseTagUrl(import.meta.env.VITE_RELEASE_TAG ?? "", OFFICIAL_RELEASES_BASE);

type LazyLicenseKey = "gpl" | "ccBySa" | "ccBy";
type LicenseModule = { default: string };
const lazyLicenseCache = new Map<LazyLicenseKey, LicenseModule>();
const lazyLicenseLoaders: Record<LazyLicenseKey, () => Promise<LicenseModule>> = {
  gpl: () => import("../../LICENSE?raw"),
  ccBySa: () => import("../../LICENSES/CC-BY-SA-4.0.txt?raw"),
  ccBy: () => import("../../LICENSES/CC-BY-4.0.txt?raw"),
};

function LazyLicenseDetails({ id, summary }: { id: LazyLicenseKey; summary: string }) {
  const [content, setContent] = useState<LicenseModule | "idle" | "loading" | "failed">(() => lazyLicenseCache.get(id) ?? "idle");
  useEffect(() => {
    if (content !== "loading") return;
    let alive = true;
    void lazyLicenseLoaders[id]().then(mod => {
      lazyLicenseCache.set(id, mod);
      if (alive) setContent(mod);
    }).catch(error => {
      recordDiagnostic("license.loadText", error, null);
      if (alive) setContent("failed");
    });
    return () => { alive = false; };
  }, [id, content]);

  return <details onToggle={event => {
    if (event.currentTarget.open && (content === "idle" || content === "failed")) setContent("loading");
  }}>
    <summary>{summary}</summary>
    {content === "failed" ? <p>
      <span role="alert">{label("无法加载许可原文。", "Could not load the license text.")}</span>{" "}
      <button type="button" className="secondary" onClick={() => setContent("loading")}>
        {label("重新加载原文", "Retry license text")}
      </button>
    </p> : typeof content === "string"
      ? <p role="status">{label("正在加载许可原文…", "Loading license text…")}</p>
      : <pre lang="en">{content.default}</pre>}
  </details>;
}

function escapePattern(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Keep short Chinese phrases together instead of splitting a word across lines. */
function LicenseParagraph({ zh, en, keep = [] }: { zh: string; en: string; keep?: string[] }) {
  const text = label(zh, en);
  if (getLocale() === "en-US" || !keep.length) return <>{text}</>;
  const pattern = new RegExp(`(${keep.map(escapePattern).join("|")})`);
  return <>{text.split(pattern).map((part, index) =>
    keep.includes(part) ? <span className="license-keep" key={index}>{part}</span> : part)}</>;
}

export default function LicenseDialog({ onOpenRelease, onClose }: {
  onOpenRelease: ReleaseOpener;
  onClose: () => void;
}) {
  return <Dialog title={label("作品商用与开源协议", "Artwork and licensing")} icon={FileText} close={onClose} className="license-dialog">
    <div className="license-body">
      <h3>{label("你的原创作品可自由商用", "Your original art is free to use commercially")}</h3>
      <p><LicenseParagraph
        zh="你可以接商稿、卖素材包，也可以把作品用于闭源付费游戏。PixelPen 不收授权费或版税，不要求署名，也不要求公开工程或游戏源码。"
        en="Take commissions, sell asset packs or ship your art in paid, closed-source games. You keep your rights. PixelPen requires no fees, credit or disclosure of project files or game source code."
        keep={["不收授权费"]}
      /></p>
      <p><LicenseParagraph
        zh="使用第三方素材、字体、代码或 AI 服务时，仍需遵守各自的授权和条款。"
        en="Third-party assets, fonts, code and AI services remain subject to their own terms."
        keep={["AI 服务时"]}
      /></p>
      <h3>{label("绘画指导与示例素材", "Art guide and samples")}</h3>
      <p><LicenseParagraph
        zh="Agent 绘画指导和专题采用 CC BY-SA 4.0。分享改编文档须使用相同或兼容许可。参考指导画自己的原创作品，无须署名或公开作品。"
        en="The Agent art guide and topics use CC BY-SA 4.0. Share adaptations under the same or a compatible license. Following the guide does not require credit or publication of your original art."
        keep={["原创作品"]}
      /></p>
      <p>{label(
        "《潮汐灯塔》《林间邮差》《星糖药水》和《精灵加工坊》预设采用 CC BY 4.0，可商用和改编。分享指导或示例时，请署名 PixelPen contributors，附来源和许可链接并标明修改。",
        "Tidewatch, Forest Courier, Starlight Potion and Sprite Tools presets use CC BY 4.0. Commercial use and adaptation are allowed. When sharing guides or samples, credit PixelPen contributors, link to the source and license, and indicate changes.",
      )}</p>
      <h3>{label("软件与插件", "Software and plugins")}</h3>
      <p>{label(
        "PixelPen 主程序采用 GPL-3.0-only，允许修改和再分发。分发二进制文件时须按 GPL 第 6 条向接收者提供对应源码或获取途径。在法律允许的范围内，本软件不提供担保。",
        "PixelPen is licensed under GPL-3.0-only. You may modify and redistribute it. When distributing binaries, provide corresponding source or access to it under section 6. No warranty is provided to the extent permitted by law.",
      )}</p>
      <p>{label(
        "Godot 和 Unity 插件采用 MIT 许可证。随游戏分发插件时，请保留各自的版权和许可声明。",
        "The Godot and Unity plugins are MIT-licensed. Keep their copyright and license notices when shipping them with your game.",
      )}</p>
      <small>Copyright © 2026 PixelPen contributors</small>
      <LazyLicenseDetails id="gpl" summary={label("GNU GPL 第 3 版", "GNU GPL version 3")} />
      <details>
        <summary>{label("版权声明与历史 MIT 许可", "Notices and historical MIT license")}</summary>
        <pre lang="en">{notice}</pre>
      </details>
      <LazyLicenseDetails id="ccBySa" summary={label("绘画指导 · CC BY-SA 4.0", "Art guide · CC BY-SA 4.0")} />
      <LazyLicenseDetails id="ccBy" summary={label("官方示例 · CC BY 4.0", "Official samples · CC BY 4.0")} />
      <h3>{label("第三方组件", "Third-party components")}</h3>
      {[
        ["React, React DOM & Scheduler · MIT", reactLicense],
        ["Lucide React & Feather · ISC / MIT", lucideLicense],
        ["Tauri API · MIT", tauriLicense],
        ["Tauri · Clipboard Manager, Dialog, Process & Updater", tauriPlugins],
        ["tslib", tslibLicense],
        ["fflate · MIT", fflateLicense],
        ["Three.js · MIT", threeLicense],
      ].map(([name, terms]) => <details key={name}>
        <summary>{name}</summary>
        <pre lang="en">{terms}</pre>
      </details>)}
    </div>
    <div className="dialog-footer">
      <ReleaseButton className="secondary" open={onOpenRelease} url={releaseUrl}
        text={label("官方发布页与源码", "Releases and source")} />
      <button type="button" className="primary" onClick={onClose}>{label("关闭", "Close")}</button>
    </div>
  </Dialog>;
}

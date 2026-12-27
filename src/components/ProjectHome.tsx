import { useEffect, useMemo, useState } from "react";
import { Ellipsis, FileImage, FilePlus2, FolderOpen, LayoutGrid, List, Pin, Play } from "lucide-react";
import fox from "../../docs/samples/fox.png";
import foxMotion from "../../docs/samples/fox.gif";
import harbor from "../../docs/samples/harbor.png";
import harborMotion from "../../docs/samples/harbor.gif";
import potion from "../../docs/samples/potion.png";
import potionMotion from "../../docs/samples/potion.gif";
import { recentProjectThumbnail } from "../core/bridge";
import type { ProjectThumbnail, SampleKind } from "../core/bridge";
import type { RecentFile } from "../core/settings";
import { label, templateOptions } from "../ui";
import type { TemplateKind } from "../ui";
import { basename, stem } from "../native";
import { AssetThumbnail } from "./AssetThumbnail";
import { SegmentedControl } from "./ui/Controls";
import { TemplateCard } from "./ui/TemplateCard";

export type ProjectHomeProps = {
  recentFiles: RecentFile[];
  runtime: boolean;
  shortcut: (id: "new" | "open") => string;
  onNew: () => void;
  onOpen: () => void;
  onOpenRecent: (path: string) => void;
  onRecentActions: (anchor: HTMLElement | { x: number; y: number }, file: RecentFile) => void;
  onSample: (kind: SampleKind) => Promise<void>;
  liveDemo: boolean;
  onError: (error: unknown) => void;
  onTemplate: (kind: TemplateKind) => void;
};

type RecentView = "grid" | "list";
const viewKey = "pixelpen.recentView";

function useRecentThumbnails(files: RecentFile[], runtime: boolean) {
  const [thumbnails, setThumbnails] = useState(() => new Map<string, ProjectThumbnail | null>());
  useEffect(() => {
    if (!runtime || !files.length) return;
    let cancelled = false;
    // Decode one file at a time to avoid keeping several large animations in memory.
    async function load() {
      for (const { path } of files) {
        const thumbnail = await recentProjectThumbnail(path).catch(() => null);
        if (cancelled) return;
        setThumbnails(previous => new Map(previous).set(path, thumbnail));
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [files, runtime]);
  return thumbnails;
}

function SampleGallery({ liveDemo, onSample, onError }: Pick<ProjectHomeProps, "onSample" | "onError" | "liveDemo">) {
  const [playing, setPlaying] = useState<SampleKind | null>(null);
  const [busy, setBusy] = useState(false);
  const demos = [
    ["harbor", harbor, harborMotion, label("潮汐灯塔", "Tidewatch"), label("16 × 16 瓦片 · 8 帧海景", "16 × 16 tiles · 8 frames")],
    ["fox", fox, foxMotion, label("林间邮差", "Forest Courier"), label("3 图层 · 6 帧动画", "3 layers · 6 frames")],
    ["potion", potion, potionMotion, label("星糖药水", "Starlight Potion"),
      liveDemo ? label("Agent 实时试画", "Agent drawing demo") : label("32 × 32 物品图标", "32 × 32 item sprite")],
  ] as const;
  const preview = (id: SampleKind) => {
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) setPlaying(id);
  };
  return <div className="sample-gallery">
    {demos.map(([id, still, motion, name, caption]) => (
      <button key={id} type="button" className={"sample-card sample-" + id} disabled={busy}
        onMouseEnter={() => preview(id)} onFocus={() => preview(id)} onBlur={() => setPlaying(null)} onMouseLeave={() => setPlaying(null)}
        onClick={() => { setBusy(true); void onSample(id).catch(onError).finally(() => setBusy(false)); }}
        data-tip={id === "potion" && liveDemo ? label("在新标签中逐笔试画", "Try drawing in a new tab") : label("打开可编辑副本", "Open an editable copy")}>
        <span className="sample-image"><img alt="" draggable={false} src={playing === id ? motion : still} /></span>
        <span className="sample-caption"><strong>{name}</strong><small>{caption}</small><Play size={15} /></span>
      </button>
    ))}
    <small className="sample-hint">{label("悬停预览，点击打开副本。示例采用 CC BY 4.0。", "Hover to preview. Click to open a copy. Samples use CC BY 4.0.")}</small>
  </div>;
}

export function ProjectHome({ recentFiles, runtime, shortcut, onNew, onOpen, onOpenRecent, onRecentActions, onTemplate, ...gallery }: ProjectHomeProps) {
  const [showSamples, setShowSamples] = useState(false);
  const [view, setView] = useState<RecentView>(() => {
    try { return localStorage.getItem(viewKey) === "list" ? "list" : "grid"; }
    catch { return "grid"; }
  });
  const newKey = shortcut("new");
  const recent = useMemo(() => showSamples ? [] : view === "list" ? recentFiles : recentFiles.slice(0, 6), [recentFiles, view, showSamples]);
  const thumbnails = useRecentThumbnails(recent, runtime);
  const openKey = shortcut("open");
  function selectView(next: RecentView) {
    setView(next);
    try { localStorage.setItem(viewKey, next); } catch { /* Keep the session choice. */ }
  }

  return <div className="project-home">
    <div className="project-home-inner">
      <section className="project-home-start" aria-labelledby="project-home-start-title">
        <h1 id="project-home-start-title">{label("开始创作", "Start creating")}</h1>
        <div className="project-home-actions">
          <button type="button" className="primary project-home-action" onClick={onNew}>
            <FilePlus2 aria-hidden="true" />
            {label("新建工程", "New project")}
            {newKey && <kbd aria-hidden="true">{newKey}</kbd>}
          </button>
          <button type="button" className="secondary project-home-action" onClick={onOpen} disabled={!runtime}>
            <FolderOpen aria-hidden="true" />
            {label("打开工程", "Open project")}
            {openKey && <kbd aria-hidden="true">{openKey}</kbd>}
          </button>
        </div>
        <h2>{label("快速模板", "Quick templates")}</h2>
        <div className="pp-template-grid project-home-template-grid">
          {templateOptions().map(([kind, title]) => (
            <TemplateCard key={kind} kind={kind} title={title} onSelect={() => onTemplate(kind)} />
          ))}
        </div>
      </section>

      <section className="project-home-recent" aria-labelledby="project-home-recent-title">
        <div className="project-home-recent-head">
          <h2 id="project-home-recent-title">{recent.length ? label("最近项目", "Recent projects") : label("示例工程", "Sample projects")}</h2>
          {recentFiles.length > 0 && <button type="button" className="secondary sample-switch" onClick={() => setShowSamples(!showSamples)}>
            {showSamples ? label("返回最近项目", "Back to recent") : label("示例工程", "Samples")}
          </button>}
          {recent.length > 0 && <SegmentedControl<RecentView> value={view}
            ariaLabel={label("最近项目视图", "Recent project view")}
            options={[
              { value: "grid", title: label("缩略图视图", "Grid view"), icon: <LayoutGrid /> },
              { value: "list", title: label("列表视图", "List view"), icon: <List /> },
            ]}
            onChange={selectView} />}
        </div>
        {recent.length ? <div className="project-home-recent-list" data-view={view}>
          {recent.map(file => {
            const { path, pinned } = file;
            const thumbnail = thumbnails.get(path);
            const filename = basename(path);
            const format = filename.split(".").at(-1)?.toUpperCase();
            const details = [format];
            if (thumbnail) {
              details.push(`${thumbnail.width} × ${thumbnail.height}`);
              if (thumbnail.frameCount > 1) details.push(`${thumbnail.frameCount} ${label("帧", "frames")}`);
            } else if (thumbnail === null) {
              details.push(label("无法预览", "Preview unavailable"));
            }
            return <div key={path} className="recent-wrap"
              onContextMenu={e => { e.preventDefault(); onRecentActions({ x: e.clientX, y: e.clientY }, file); }}>
              <button type="button" className="project-home-recent-item" data-tip={path}
              aria-label={filename} aria-description={path} onClick={() => onOpenRecent(path)} disabled={!runtime}>
              <span className="project-home-art checker checker-slate" aria-hidden="true">
                {thumbnail ? <AssetThumbnail png={thumbnail.png} size={128} /> : <FileImage size={22} />}
              </span>
              <span className="project-home-recent-copy">
                <strong>{pinned && <Pin size={12} />}{view === "list" ? filename : stem(path) || filename}</strong>
                <small>{view === "list" ? path : details.join(" · ")}</small>
              </span>
              </button>
              <button type="button" className="recent-actions pp-icon" aria-label={label("管理最近项目 · ", "Recent options · ") + filename}
                onClick={e => onRecentActions(e.currentTarget, file)}><Ellipsis size={16} /></button>
            </div>;
          })}
        </div> : <SampleGallery {...gallery} />}
        {!!recent.length && view === "grid" && recentFiles.length > 6 && <button type="button" className="all-recents" onClick={() => selectView("list")}>
          {label(`查看全部 ${recentFiles.length} 个项目`, `View all ${recentFiles.length} projects`)}
        </button>}
      </section>
    </div>
  </div>;
}

export default ProjectHome;

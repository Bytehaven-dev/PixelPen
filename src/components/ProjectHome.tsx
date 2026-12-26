import { useEffect, useMemo, useState } from "react";
import { FileImage, FilePlus2, FolderOpen, Image, LayoutGrid, List } from "lucide-react";
import { recentProjectThumbnail } from "../core/bridge";
import type { ProjectThumbnail } from "../core/bridge";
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

export function ProjectHome({ recentFiles, runtime, shortcut, onNew, onOpen, onOpenRecent, onTemplate }: ProjectHomeProps) {
  const recent = useMemo(() => recentFiles.slice(0, 6), [recentFiles]);
  const thumbnails = useRecentThumbnails(recent, runtime);
  const [view, setView] = useState<RecentView>(() => {
    try { return localStorage.getItem(viewKey) === "list" ? "list" : "grid"; }
    catch { return "grid"; }
  });
  const newKey = shortcut("new");
  const openKey = shortcut("open");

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
          <h2 id="project-home-recent-title">{label("最近项目", "Recent projects")}</h2>
          {recent.length > 0 && <SegmentedControl<RecentView> value={view}
            ariaLabel={label("最近项目视图", "Recent project view")}
            options={[
              { value: "grid", title: label("缩略图视图", "Grid view"), icon: <LayoutGrid /> },
              { value: "list", title: label("列表视图", "List view"), icon: <List /> },
            ]}
            onChange={next => {
              setView(next);
              try { localStorage.setItem(viewKey, next); } catch { /* Keep the session choice. */ }
            }} />}
        </div>
        {recent.length ? <div className="project-home-recent-list" data-view={view}>
          {recent.map(({ path }) => {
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
            return <button key={path} type="button" className="project-home-recent-item" data-tip={path}
              aria-label={filename} aria-description={path} onClick={() => onOpenRecent(path)} disabled={!runtime}>
              <span className="project-home-art checker checker-slate" aria-hidden="true">
                {thumbnail ? <AssetThumbnail png={thumbnail.png} size={128} /> : <FileImage size={22} />}
              </span>
              <span className="project-home-recent-copy">
                <strong>{view === "list" ? filename : stem(path) || filename}</strong>
                <small>{view === "list" ? path : details.join(" · ")}</small>
              </span>
            </button>;
          })}
        </div> : <div className="project-home-empty">
          <Image size={30} aria-hidden="true" />
          <p>{label("还没有最近项目", "No recent projects yet")}</p>
        </div>}
      </section>
    </div>
  </div>;
}

export default ProjectHome;

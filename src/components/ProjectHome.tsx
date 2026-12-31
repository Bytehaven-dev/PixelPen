import type { Result } from "../core/errors";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ArrowUpRight, Ellipsis, FileImage, FilePlus2, FolderOpen, History, LayoutGrid, List, Pin } from "lucide-react";
import fox from "../../docs/samples/fox.png";
import harbor from "../../docs/samples/harbor.png";
import potion from "../../docs/samples/potion.png";
import { sampleNames } from "../core/sampleNames";
import { recentProjectThumbnail } from "../core/bridge";
import type { ProjectThumbnail, RecoverySnapshot, SampleKind } from "../core/bridge";
import { pathKey } from "../core/projectAssets";
import { recordDiagnostic } from "../core/diagnostics";
import type { RecentFile } from "../core/settings";
import { projectFolders } from "../core/projectHistory";
import { label, templateOptions } from "../ui";
import type { TemplateKind } from "../ui";
import { basename, stem } from "../native";
import { AssetThumbnail } from "./AssetThumbnail";
import { SegmentedControl } from "./ui/Controls";
import { TemplateCard } from "./ui/TemplateCard";

export type ProjectHomeProps = {
  welcome?: ReactNode;
  recentFiles: RecentFile[];
  pending: readonly RecoverySnapshot[];
  onRecover: () => void;
  runtime: boolean;
  shortcut: (id: "new" | "open") => string;
  onNew: () => void;
  onOpen: () => void;
  onOpenRecent: (path: string) => void;
  onRecentActions: (anchor: HTMLElement | { x: number; y: number }, file: RecentFile) => void;
  onSample: (kind: SampleKind) => Promise<Result<void>>;
  onError: (error: unknown) => void;
  onTemplate: (kind: TemplateKind) => void;
};

type RecentView = "grid" | "list";
const viewKey = "pixelpen.recentView";

function useRecentThumbnails(files: RecentFile[], enabled: boolean) {
  const listRef = useRef<HTMLDivElement>(null);
  const [thumbnails, setThumbnails] = useState(() => new Map<string, ProjectThumbnail | null>());
  useEffect(() => {
    const list = listRef.current;
    if (!enabled || !list) return;
    const cards = Array.from(list.children);
    let cancelled = false;
    // Only queue visible cards. Decoding a preview can load a whole animation.
    let queue = Promise.resolve();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        const { path } = files[cards.indexOf(entry.target)];
        queue = queue.then(async () => {
          if (cancelled) return;
          const thumbnail = await recentProjectThumbnail(path).catch(error => {
            recordDiagnostic("home.thumbnail", error, null);
            return null;
          });
          if (!cancelled) setThumbnails(previous => new Map(previous).set(path, thumbnail));
        });
      }
    }, { root: list });
    cards.forEach(card => observer.observe(card));
    return () => { cancelled = true; observer.disconnect(); };
  }, [files, enabled]);
  return { thumbnails, listRef };
}

// A gallery reopened mid-import can await the same request as the original one.
const sampleMotionCache = new Map<SampleKind, Promise<string | null>>();
const sampleMotionLoaders: Record<SampleKind, () => Promise<{ default: string }>> = {
  harbor: () => import("../../docs/samples/harbor.gif"),
  fox: () => import("../../docs/samples/fox.gif"),
  potion: () => import("../../docs/samples/potion.gif"),
};

function loadSampleMotion(id: SampleKind) {
  const cached = sampleMotionCache.get(id);
  if (cached) return cached;
  const motion = sampleMotionLoaders[id]().then(mod => mod.default).catch(error => {
    sampleMotionCache.delete(id);
    recordDiagnostic("home.sampleMotion", error, null);
    return null;
  });
  sampleMotionCache.set(id, motion);
  return motion;
}

const SampleGallery = memo(function SampleGallery({ onSample, onError }: Pick<ProjectHomeProps, "onSample" | "onError">) {
  const reducedMotion = useMemo(() => matchMedia("(prefers-reduced-motion: reduce)"), []);
  const [playing, setPlaying] = useState<SampleKind | null>(null);
  const [motions, setMotions] = useState<Partial<Record<SampleKind, string>>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const stop = () => { if (reducedMotion.matches) setPlaying(null); };
    reducedMotion.addEventListener("change", stop);
    return () => reducedMotion.removeEventListener("change", stop);
  }, [reducedMotion]);
  useEffect(() => {
    if (!playing || motions[playing]) return;
    let cancelled = false;
    void loadSampleMotion(playing).then(src => {
      if (!cancelled && src && !reducedMotion.matches) setMotions(prev => ({ ...prev, [playing]: src }));
    });
    return () => { cancelled = true; };
  }, [playing, motions, reducedMotion]);
  const demos = [
    ["harbor", harbor, label(...sampleNames.harbor), label("8 帧海景 · 昼夜换色", "8 frames · Day and night")],
    ["fox", fox, label(...sampleNames.fox), label("6 帧动画 · 四色围巾", "6 frames · 4 scarf styles")],
    ["potion", potion, label(...sampleNames.potion), label("32×32 · 星芯自发光", "32×32 · Emissive star")],
  ] as const;
  const preview = (id: SampleKind) => {
    if (reducedMotion.matches) return;
    setPlaying(id);
  };
  const copyHint = label("打开可编辑副本", "Open an editable copy");
  return <div className="sample-gallery" aria-busy={busy}>
    {demos.map(([id, still, name, caption]) => (
      <button key={id} type="button" className={"sample-card sample-" + id} disabled={busy}
        onMouseEnter={() => preview(id)} onFocus={() => preview(id)} onBlur={() => setPlaying(null)} onMouseLeave={() => setPlaying(null)}
        onClick={() => {
          setBusy(true);
          void onSample(id).then(result => {
            if (!result.ok && result.error.kind !== "cancelled") onError(result.error);
          }).catch(onError).finally(() => setBusy(false));
        }}
        data-tip={copyHint} aria-description={copyHint}>
        <span className="sample-image"><img alt="" draggable={false} src={(playing === id && motions[id]) || still} /></span>
        <span className="sample-caption"><strong>{name}</strong><small>{caption}</small><ArrowUpRight size={15} aria-hidden /></span>
      </button>
    ))}
  </div>;
});

const RecentProject = memo(function RecentProject({ file, folder, view, thumbnail, hasSnapshot, runtime, onOpenRecent, onRecentActions }:
  Pick<ProjectHomeProps, "runtime" | "onOpenRecent" | "onRecentActions"> & {
    file: RecentFile; folder?: string; view: RecentView; thumbnail?: ProjectThumbnail | null; hasSnapshot: boolean;
  }) {
  const { path, pinned } = file;
  const filename = basename(path);
  const name = folder ? filename + " · " + folder : filename;
  const format = filename.lastIndexOf(".") > 0 ? filename.split(".").at(-1)?.toUpperCase() : undefined;
  const size = thumbnail ? `${thumbnail.width}×${thumbnail.height}` : "";
  const frames = thumbnail && thumbnail.frameCount > 1 ? `${thumbnail.frameCount} ${label("帧", "frames")}` : "";
  const stats = thumbnail === null ? label("无法预览", "Preview unavailable") : [size, frames].filter(Boolean).join(" · ");
  const hint = hasSnapshot ? path + label(" · 打开磁盘原稿。快照请从“待恢复”打开。", " · Opens the saved file. Find snapshots in Pending recovery.") : path;
  // Keep the distinguishing part of a long path visible before truncating the shared prefix.
  const split = folder ? Math.max(0, path.length - filename.length - folder.length - 1) : 0;

  return <div className="recent-wrap"
    onContextMenu={e => { e.preventDefault(); onRecentActions({ x: e.clientX, y: e.clientY }, file); }}>
    <button type="button" className="project-home-recent-item" data-tip={hint} aria-label={name}
      aria-description={stats ? hint + " · " + stats : hint} onClick={() => onOpenRecent(path)} disabled={!runtime}>
      <span className="project-home-art checker checker-slate" aria-hidden="true">
        {thumbnail ? <AssetThumbnail png={thumbnail.png} size={128} /> : <FileImage size={22} />}
      </span>
      <span className="project-home-recent-copy">
        <strong>{pinned && <Pin size={12} aria-hidden />}{view === "list" ? filename : stem(path) || filename}</strong>
        {view === "list" ? <small className="recent-path">
          {split > 0 && <span>{path.slice(0, split)}</span>}<span>{path.slice(split)}</span>
        </small> : folder && <small className="recent-folder">{folder}</small>}
        <small className="recent-meta">
          {hasSnapshot && <span className="recent-pending">{label("有待恢复快照", "Snapshot pending")}</span>}
          {stats && <span>{stats}</span>}
          {!hasSnapshot && view === "grid" && format && <span>{format}</span>}
        </small>
      </span>
    </button>
    <button type="button" className="recent-actions pp-icon" aria-haspopup="menu" aria-label={label("管理最近项目 · ", "Recent options · ") + name}
      aria-description={path} onClick={e => onRecentActions(e.currentTarget, file)}><Ellipsis size={16} /></button>
  </div>;
});

export function ProjectHome({ welcome, recentFiles, pending, onRecover, runtime, shortcut, onNew, onOpen, onOpenRecent, onRecentActions, onTemplate, ...gallery }: ProjectHomeProps) {
  const [collection, setCollection] = useState<"recent" | "samples">();
  const [view, setView] = useState<RecentView>(() => {
    try { return localStorage.getItem(viewKey) === "list" ? "list" : "grid"; }
    catch (error) { recordDiagnostic("home.viewRead", error, null); return "grid"; }
  });
  const newKey = shortcut("new");
  const hasRecent = recentFiles.length > 0;
  const showRecent = hasRecent && collection !== "samples";
  const { thumbnails, listRef } = useRecentThumbnails(recentFiles, runtime && showRecent);
  const folders = useMemo(() => projectFolders(recentFiles.map(file => file.path)), [recentFiles]);
  const sources = useMemo(() => new Set(pending.flatMap(row => !row.path && row.sourcePath ? [pathKey(row.sourcePath)] : [])), [pending]);
  const unverified = pending.filter(row => row.unverified).length;
  const openKey = shortcut("open");
  function selectView(next: RecentView) {
    if (next !== view) listRef.current?.scrollTo(0, 0);
    setView(next);
    try { localStorage.setItem(viewKey, next); }
    catch (error) { recordDiagnostic("home.viewWrite", error, null); }
  }

  return <div className="project-home">
    <div className="project-home-inner">
      <section className="project-home-start" aria-labelledby="project-home-start-title">
        <h1 id="project-home-start-title">{hasRecent ? label("继续创作", "Continue creating") : label("开始创作", "Start creating")}</h1>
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
      </section>

      {welcome}
      <section className="project-home-recent" data-collection={collection} aria-labelledby="project-home-recent-title">
        <div className="project-home-recent-head">
          <h2 id="project-home-recent-title">{showRecent ? label("最近项目", "Recent projects") : label("示例工程", "Sample projects")}</h2>
          {pending.length > 0 && <button type="button" className="secondary project-home-recover" onClick={onRecover}
            data-tip={unverified ? label("部分恢复记录未能核实，点击重新读取。", "Some recovery entries could not be verified. Open to retry.") : undefined}>
            <History size={15} aria-hidden />{label("待恢复", "Pending recovery")} · {pending.length}
            {unverified > 0 && <span>{label(`待核实 ${unverified}`, `${unverified} unverified`)}</span>}
          </button>}
          {hasRecent && <button type="button" className="secondary sample-switch" onClick={() => setCollection(showRecent ? "samples" : "recent")}>
            {showRecent ? label("示例工程", "Samples") : label("返回最近项目", "Back to recent")}
          </button>}
          {showRecent && <SegmentedControl<RecentView> value={view}
            ariaLabel={label("最近项目视图", "Recent project view")}
            options={[
              { value: "grid", title: label("缩略图视图", "Grid view"), icon: <LayoutGrid /> },
              { value: "list", title: label("列表视图", "List view"), icon: <List /> },
            ]}
            onChange={selectView} />}
        </div>
        {showRecent ? <div className="project-home-history">
          <div ref={listRef} className="project-home-recent-list" data-view={view}>
            {recentFiles.map(file => <RecentProject key={file.path} file={file} folder={folders.get(file.path)} view={view}
              hasSnapshot={sources.has(pathKey(file.path))}
              thumbnail={thumbnails.get(file.path)} runtime={runtime} onOpenRecent={onOpenRecent} onRecentActions={onRecentActions} />)}
          </div>
        </div> : <SampleGallery {...gallery} />}
      </section>

      <section className="project-home-presets" aria-labelledby="project-home-presets-title">
        <h2 id="project-home-presets-title">{label("快速创建", "Quick create")}</h2>
        <div className="pp-template-grid project-home-template-grid">
          {templateOptions().map(([kind]) => (
            <TemplateCard key={kind} kind={kind} quick onSelect={() => onTemplate(kind)} />
          ))}
        </div>
      </section>
    </div>
  </div>;
}

export default ProjectHome;

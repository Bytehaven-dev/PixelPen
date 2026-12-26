import { Clock, FileImage, FilePlus2, FolderOpen, Image } from "lucide-react";
import type { RecentFile } from "../core/settings";
import { label, templateOptions } from "../ui";
import type { TemplateKind } from "../ui";
import { basename } from "../native";
import { TemplateCard } from "./ui/TemplateCard";

export type ProjectHomeProps = {
  recentFiles: RecentFile[];
  runtime: boolean;
  onNew: () => void;
  onOpen: () => void;
  onOpenRecent: (path: string) => void;
  onTemplate: (kind: TemplateKind) => void;
};

export function ProjectHome({ recentFiles, runtime, onNew, onOpen, onOpenRecent, onTemplate }: ProjectHomeProps) {
  const recent = recentFiles.slice(0, 6);
  return <div className="project-home">
    <div className="project-home-inner">
      <header className="project-home-intro">
        <h1>{label("开始创作", "Start creating")}</h1>
      </header>

      <div className="project-home-grid">
        <section className="project-home-panel project-home-start" aria-labelledby="project-home-start-title">
          <div className="project-home-panel-head">
            <h2 id="project-home-start-title">{label("开始一个工程", "Start a project")}</h2>
            <FilePlus2 size={18} aria-hidden="true" />
          </div>
          <div className="project-home-actions">
            <button type="button" className="primary project-home-action" onClick={onNew}>
              <FilePlus2 size={16} aria-hidden="true" />
              <span>{label("新建工程", "New project")}</span>
            </button>
            <button type="button" className="secondary project-home-action" onClick={onOpen} disabled={!runtime}>
              <FolderOpen size={16} aria-hidden="true" />
              <span>{label("打开工程", "Open project")}</span>
            </button>
          </div>
          <h3 className="project-home-section-head">{label("快速模板", "Quick templates")}</h3>
          <div className="pp-template-grid project-home-template-grid" aria-label={label("游戏模板", "Game templates")}>
            {templateOptions().map(([kind, title]) => (
              <TemplateCard key={kind} kind={kind} title={title} onSelect={() => onTemplate(kind)} />
            ))}
          </div>
        </section>

        <section className="project-home-panel project-home-recent" aria-labelledby="project-home-recent-title">
          <div className="project-home-panel-head">
            <h2 id="project-home-recent-title">{label("最近项目", "Recent projects")}</h2>
            <Clock size={18} aria-hidden="true" />
          </div>
          {recent.length ? <div className="project-home-recent-list">
            {recent.map(({ path }) => (
              <button key={path} type="button" className="project-home-recent-item" onClick={() => onOpenRecent(path)} disabled={!runtime}>
                <span className="project-home-recent-icon"><FileImage size={15} aria-hidden="true" /></span>
                <span className="project-home-recent-copy">
                  <strong>{basename(path)}</strong>
                  <small>{path}</small>
                </span>
              </button>
            ))}
          </div> : <div className="project-home-empty">
            <Image size={22} aria-hidden="true" />
            <p>{label("还没有最近项目", "No recent projects yet")}</p>
          </div>}
        </section>
      </div>
    </div>
  </div>;
}

export default ProjectHome;

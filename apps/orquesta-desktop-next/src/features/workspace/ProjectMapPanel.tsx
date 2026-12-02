import { useMemo, type ReactNode } from 'react';
import { ExternalLink, GitCommitHorizontal } from 'lucide-react';
import type { AssistantRequestItem, ProjectActivityEntry, WorkspaceSnapshot } from '../../domain/models';
import { AssignmentPlan } from './AssignmentPlan';
import { ProjectFileTree } from './ProjectFileTree';

interface ProjectMapPanelProps {
  snapshot: WorkspaceSnapshot;
  locale: 'ja' | 'en';
  requests?: AssistantRequestItem[];
  plansLoading?: boolean;
  plansUnavailable?: boolean;
  observation?: ReactNode;
  fileSearch?: string;
  onClearFileSearch?(): void;
}

function ActivityCard({ entry, titles, actor, ja, anchored = false }: {
  entry: ProjectActivityEntry; titles: ReadonlyMap<string, string>; actor?: string; ja: boolean; anchored?: boolean;
}) {
  const kind = ja ? ({ decision: '方針', trial: '試行', plan: '計画', record: '記録' } as Record<string, string>)[entry.kind] ?? entry.kind : entry.kind;
  return <article className="project-record-card" id={anchored ? `project-record-${entry.id}` : undefined} tabIndex={anchored ? -1 : undefined}>
    <header><span>{kind}</span>{entry.planStatus && <b>{entry.planStatus}</b>}</header>
    <h3>{entry.title}</h3>
    {actor && <p>{actor}</p>}
    {entry.supersedes.length > 0 && <div className="project-record-supersedes">
      <GitCommitHorizontal aria-hidden="true" /><span>{ja ? '見直した方針・試行' : 'Revises'}</span>
      {entry.supersedes.map(id => titles.has(id)
        ? <a key={id} href={`#project-record-${encodeURIComponent(id)}`}>{titles.get(id)}</a>
        : <code key={id}>{id}</code>)}
    </div>}
    {(entry.source || entry.evidenceRefs.length > 0) && <details className="project-record-provenance">
      <summary>{ja ? '根拠を見る' : 'Show sources'}</summary>
      <div className="project-record-evidence">{[...new Set([entry.source, ...entry.evidenceRefs].filter(Boolean))].map(ref => <code key={ref}>{ref}</code>)}</div>
    </details>}
    {entry.links.length > 0 && <footer>{entry.links.map((link) => <a key={`${link.href}:${link.label}`} href={link.href} target="_blank" rel="noreferrer">{link.label}<ExternalLink aria-hidden="true" /></a>)}</footer>}
  </article>;
}

export function ProjectMapPanel({ snapshot, locale, requests = [], plansLoading, plansUnavailable, observation, fileSearch, onClearFileSearch }: ProjectMapPanelProps) {
  const map = snapshot.projectMap;
  const files = map?.files ?? [];
  const activities = map?.activities ?? [];
  const ja = locale === 'ja';
  const titles = useMemo(() => new Map(map?.activities.map(entry => [entry.id, entry.title])), [map?.activities]);
  const actors = useMemo(() => new Map(snapshot.agents.map(agent => [agent.id, agent.displayName])), [snapshot.agents]);
  const card = (entry: ProjectActivityEntry, anchored = false) => <ActivityCard key={entry.id} entry={entry} titles={titles}
    actor={entry.actor ? actors.get(entry.actor) ?? entry.actor : undefined} ja={ja} anchored={anchored} />;
  const confirmed = requests.filter(request => request.status === 'confirmed');
  const decisionNotes = requests.filter(request => request.status !== 'withdrawn' && request.decisions.trim() &&
    !activities.some(entry => entry.source === request.sourceMessageId && entry.title.trim() === request.decisions.trim()));
  const planRecords = activities.filter((entry) => entry.planStatus !== null || entry.kind === 'plan');

  return <div className="project-map-panel">
    <section className="project-plan-column" aria-labelledby="project-plan-title">
      <header><h2 id="project-plan-title">{ja ? '計画と作業' : 'Plan & work'}</h2></header>
      {plansUnavailable && <p className="project-map-empty" role="status">{ja ? '依頼の計画を取得できませんでした。' : 'The request plans could not be loaded.'}</p>}
      {confirmed.length === 0 && snapshot.phases.length === 0 && snapshot.tasks.length === 0 && planRecords.length === 0
        ? !plansUnavailable && <p className="project-map-empty">{plansLoading ? (ja ? '計画を読み込み中…' : 'Loading plans…') : (ja ? '計画はまだありません。' : 'No plans yet.')}</p>
        : <div className="project-plan-list">
        {confirmed.map(item => <article key={item.id}><h3>{item.title}</h3>
          {item.planning ? <AssignmentPlan item={item} ja={ja} /> : <p>{ja ? '依頼受付済み' : 'Request received'}</p>}
        </article>)}
        {snapshot.phases.map((phase) => <article key={phase.id}><span>{phase.status}</span><h3>{phase.title}</h3>{phase.summary && <p>{phase.summary}</p>}<small>{phase.completedItemCount}/{phase.itemCount}</small></article>)}
        {snapshot.tasks.map((task) => <article key={task.id} className="is-task"><span>{task.state}</span><h3>{task.title}</h3>{task.progressSummary && <p>{task.progressSummary}</p>}</article>)}
        {planRecords.map(entry => card(entry))}
      </div>}
    </section>
    <section className="project-files-column" aria-labelledby="project-files-title">
      <header><h2 id="project-files-title">{ja ? 'ファイルツリー' : 'File tree'}</h2></header>
      {observation}
      {map?.filesPartial && files.length > 0 && <p className="project-map-empty">{ja ? '読み込めた範囲のファイルを表示しています。' : 'Showing the files available in this scan.'}</p>}
      {files.length === 0 && !fileSearch ? <p className="project-map-empty">{map?.filesPartial
        ? (ja ? 'フォルダーの内容を読み取れませんでした。' : 'The folder contents could not be read.')
        : map?.testFiles
        ? (locale === 'ja' ? '記録されたファイルはありません。' : 'The inventory contains no files.')
        : (locale === 'ja' ? 'ファイル構造はまだ読み込まれていません。' : 'Project structure has not been read yet.')}
      </p> : <ProjectFileTree key={fileSearch ?? ''} files={files} locale={locale}
        projectRoot={snapshot.project.rootPath} activityPath={fileSearch} clearSearch={onClearFileSearch} />}
    </section>
    <aside className="project-records-column" aria-labelledby="project-records-title">
      <header><h2 id="project-records-title">{ja ? '判断と実験' : 'Decisions & trials'}</h2></header>
      {activities.length === 0 && decisionNotes.length === 0 && <p className="project-map-empty">{ja ? '保存された判断や実験はまだありません。' : 'No persisted decisions or trials are available yet.'}</p>}
      {activities.slice().reverse().map(entry => card(entry, true))}
      {decisionNotes.map(request => <article className="project-record-card" key={request.id}>
        <header><span>{request.status === 'draft' ? (ja ? '相談メモ' : 'Discussion note') : (ja ? '依頼の決定事項' : 'Request decisions')}</span></header>
        <h3>{request.title}</h3><p>{request.decisions}</p>
        <details className="project-record-provenance"><summary>{ja ? '根拠を見る' : 'Show sources'}</summary><code>{request.sourceMessageId}</code></details>
      </article>)}
    </aside>
  </div>;
}

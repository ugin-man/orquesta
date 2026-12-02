import { useMemo, type ReactNode } from 'react';
import { ExternalLink, FileText } from 'lucide-react';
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
  onFindFile?(path: string): void;
}

const recordLabels = {
  idea: { ja: '構想', en: 'Idea' },
  in_progress: { ja: '実装中', en: 'In progress' },
  partial: { ja: '部品あり・未接続', en: 'Partially implemented' },
  verified: { ja: '確認済み', en: 'Verified' },
  replaced: { ja: '見直し済み', en: 'Superseded' },
};

function RecordReferences({ label, ids, labels }: { label: string; ids: string[]; labels: ReadonlyMap<string, string> }) {
  if (!ids.length) return null;
  return <div className="project-record-references">
    <span>{label}</span>
    {ids.map(id => labels.has(id)
      ? <a key={id} href={`#project-record-${encodeURIComponent(id)}`}>{labels.get(id)}</a>
      : <code key={id}>{id}</code>)}
  </div>;
}

type Backlinks = { replacedBy: string[]; adoptedBy: string[]; related: string[] };

function recordStatus(status: string | null, locale: 'ja' | 'en') {
  return status && (recordLabels[status as keyof typeof recordLabels]?.[locale] ?? status);
}

function ActivityCard({ entry, labels, actor, locale, backlinks, onFindFile }: {
  entry: ProjectActivityEntry;
  labels: ReadonlyMap<string, string>;
  actor?: string;
  locale: 'ja' | 'en';
  backlinks?: Backlinks;
  onFindFile?(path: string): void;
}) {
  const ja = locale === 'ja';
  const kind = ja ? ({ decision: '方針', trial: '試行', plan: '計画', record: '記録' } as Record<string, string>)[entry.kind] ?? entry.kind : entry.kind;
  const status = recordStatus(entry.planStatus, locale);
  const label = [status, backlinks?.replacedBy.length ? recordLabels.replaced[locale] : null].filter(Boolean).join(' · ');
  const delivery = entry.coordinatorDelivery;
  const deliveryLabel = delivery && ({
    pending: ja ? '統括者への配信待ち' : 'Awaiting coordinator',
    received: ja ? '統括者が受信済み' : 'Received by coordinator',
    failed: ja ? '統括者への配信を要確認' : 'Coordinator delivery needs attention',
  }[delivery.status]);
  const related = [...new Set([...(entry.related ?? []), ...(backlinks?.related ?? [])])];
  return <article className="project-record-card" id={`project-record-${entry.id}`} tabIndex={-1}>
    <header><span>{kind}</span>{label && <b>{label}</b>}</header>
    <h3>{entry.title}</h3>
    {deliveryLabel && <p className="project-record-details">{deliveryLabel}</p>}
    {delivery?.summary && <p className="project-record-details">{delivery.summary}</p>}
    {entry.details && <p className="project-record-details">{entry.details}</p>}
    {(actor || entry.createdAt) && <div className="project-record-attribution">
      {actor && <span>{actor}</span>}
      {entry.createdAt && <time dateTime={entry.createdAt}>{entry.createdAt.slice(0, 10)}</time>}
    </div>}
    <RecordReferences label={ja ? '関連する計画・記録' : 'Related plans & records'} ids={related} labels={labels} />
    <RecordReferences label={ja ? '採用した案' : 'Adopts'} ids={entry.adopts ?? []} labels={labels} />
    <RecordReferences label={ja ? '採用した方針' : 'Adopted by'} ids={backlinks?.adoptedBy ?? []} labels={labels} />
    <RecordReferences label={ja ? '見直した方針・試行' : 'Revises'} ids={entry.supersedes} labels={labels} />
    <RecordReferences label={ja ? '後継の記録' : 'Superseded by'} ids={backlinks?.replacedBy ?? []} labels={labels} />
    {(entry.source || delivery || entry.evidenceRefs.length > 0 || entry.links.length > 0) && <details className="project-record-provenance">
      <summary>{ja ? '根拠を見る' : 'Show sources'}</summary>
      {delivery && <blockquote>{delivery.quote}</blockquote>}
      <div className="project-record-evidence">
        {entry.source && <code title={ja ? '会話の参照ID' : 'Conversation reference'}>{entry.source}</code>}
        {[...new Set(entry.evidenceRefs)].map(ref => onFindFile
          ? <button key={ref} type="button" onClick={() => onFindFile(ref)}><FileText aria-hidden="true" />{ref}</button>
          : <code key={ref}>{ref}</code>)}
      </div>
      {entry.links.length > 0 && <footer>{entry.links.map((link) => <a key={`${link.href}:${link.label}`} href={link.href} target="_blank" rel="noreferrer">{link.label}<ExternalLink aria-hidden="true" /></a>)}</footer>}
    </details>}
  </article>;
}

export function ProjectMapPanel({ snapshot, locale, requests = [], plansLoading, plansUnavailable, observation, fileSearch, onClearFileSearch, onFindFile }: ProjectMapPanelProps) {
  const map = snapshot.projectMap;
  const files = map?.files ?? [];
  const activities = map?.activities ?? [];
  const ja = locale === 'ja';
  const { labels, backlinks } = useMemo(() => {
    const labels = new Map<string, string>();
    const backlinks = new Map<string, Backlinks>();
    for (const entry of map?.activities ?? []) {
      const relationships = {
        replacedBy: entry.supersedes,
        adoptedBy: entry.adopts ?? [],
        related: entry.related ?? [],
      } satisfies Record<keyof Backlinks, string[]>;
      for (const key of Object.keys(relationships) as Array<keyof Backlinks>) {
        for (const id of new Set(relationships[key])) {
          const refs = backlinks.get(id) ?? { replacedBy: [], adoptedBy: [], related: [] };
          refs[key].push(entry.id);
          backlinks.set(id, refs);
        }
      }
    }
    for (const entry of map?.activities ?? []) {
      const status = backlinks.get(entry.id)?.replacedBy.length ? recordLabels.replaced[locale] : recordStatus(entry.planStatus, locale);
      labels.set(entry.id, entry.kind === 'plan' && status ? `${entry.title} (${status})` : entry.title);
    }
    return { labels, backlinks };
  }, [locale, map?.activities]);
  const actors = useMemo(() => new Map(snapshot.agents.map(agent => [agent.id, agent.displayName])), [snapshot.agents]);
  const card = (entry: ProjectActivityEntry) => <ActivityCard key={entry.id} entry={entry} labels={labels}
    actor={entry.actor ? actors.get(entry.actor) ?? entry.actor : undefined} locale={locale}
    backlinks={backlinks.get(entry.id)} onFindFile={onFindFile} />;
  const confirmed = requests.filter(request => request.status === 'confirmed');
  const decisionNotes = requests.filter(request => request.status !== 'withdrawn' && request.decisions.trim() &&
    !activities.some(entry => entry.source === request.sourceMessageId && entry.title.trim() === request.decisions.trim()));
  const planRecords = activities.filter(entry => entry.kind === 'plan').reverse();
  const recordEntries = activities.filter(entry => entry.kind !== 'plan').reverse();

  return <div className="project-map-panel">
    <section className="project-plan-column" aria-labelledby="project-plan-title">
      <header><h2 id="project-plan-title">{ja ? '計画と作業' : 'Plan & work'}</h2></header>
      {plansUnavailable && <p className="project-map-empty" role="status">{ja ? '依頼の計画を取得できませんでした。' : 'The request plans could not be loaded.'}</p>}
      {confirmed.length === 0 && snapshot.phases.length === 0 && snapshot.tasks.length === 0 && planRecords.length === 0
        ? !plansUnavailable && <p className="project-map-empty">{plansLoading ? (ja ? '計画を読み込み中…' : 'Loading plans…') : (ja ? '計画はまだありません。' : 'No plans yet.')}</p>
        : <div className="project-plan-list">
        {planRecords.map(card)}
        {confirmed.map(item => <article key={item.id}><h3>{item.title}</h3>
          {item.planning ? <AssignmentPlan item={item} ja={ja} /> : <p>{ja ? '依頼受付済み' : 'Request received'}</p>}
        </article>)}
        {snapshot.phases.map((phase) => <article key={phase.id}><span>{phase.status}</span><h3>{phase.title}</h3>{phase.summary && <p>{phase.summary}</p>}<small>{phase.completedItemCount}/{phase.itemCount}</small></article>)}
        {snapshot.tasks.map((task) => <article key={task.id} className="is-task"><span>{task.state}</span><h3>{task.title}</h3>{task.progressSummary && <p>{task.progressSummary}</p>}</article>)}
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
      {recordEntries.length === 0 && decisionNotes.length === 0 && <p className="project-map-empty">{ja ? '保存された判断や実験はまだありません。' : 'No persisted decisions or trials are available yet.'}</p>}
      {recordEntries.map(card)}
      {decisionNotes.map(request => <article className="project-record-card" key={request.id}>
        <header><span>{request.status === 'draft' ? (ja ? '相談メモ' : 'Discussion note') : (ja ? '依頼の決定事項' : 'Request decisions')}</span></header>
        <h3>{request.title}</h3><p>{request.decisions}</p>
        <details className="project-record-provenance"><summary>{ja ? '根拠を見る' : 'Show sources'}</summary><code>{request.sourceMessageId}</code></details>
      </article>)}
    </aside>
  </div>;
}

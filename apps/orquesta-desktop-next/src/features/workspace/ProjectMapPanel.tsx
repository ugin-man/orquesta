import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ExternalLink, FileText } from 'lucide-react';
import type { AssistantRequestItem, ProjectActivityEntry, WorkspaceSnapshot } from '../../domain/models';
import { AssignmentPlan } from './AssignmentPlan';
import { ProjectFileTree } from './ProjectFileTree';
import { VisualPlanMap } from './VisualPlanMap';

interface ProjectMapPanelProps {
  snapshot: WorkspaceSnapshot;
  locale: 'ja' | 'en';
  requests?: AssistantRequestItem[];
  plansLoading?: boolean;
  requestsVerified?: boolean;
  plansUnavailable?: boolean;
  observation?: ReactNode;
  fileSearch?: string;
  onClearFileSearch?(): void;
  onFindFile?(path: string): void;
  recordTarget?: { id: string };
  onOpenConversation?(agentId: string, source: string): void;
}

const recordLabels = {
  idea: { ja: '構想', en: 'Idea' },
  in_progress: { ja: '実装中', en: 'In progress' },
  partial: { ja: '部品あり・未接続', en: 'Partially implemented' },
  verified: { ja: '確認済み', en: 'Verified' },
  replaced: { ja: '見直し済み', en: 'Superseded' },
  missing_evidence: { ja: '確認根拠なし', en: 'Verification evidence missing' },
};

function RecordReferences({ label, ids, labels, onSelect }: {
  label: string; ids: string[]; labels: ReadonlyMap<string, string>; onSelect?(id: string): void;
}) {
  if (!ids.length) return null;
  return <div className="project-record-references">
    <span>{label}</span>
    {ids.map(id => labels.has(id)
      ? onSelect
        ? <button key={id} type="button" className="visual-plan-detail-link" onClick={() => onSelect(id)}>{labels.get(id)}</button>
        : <a key={id} href={`#project-record-${encodeURIComponent(id)}`}>{labels.get(id)}</a>
      : <code key={id}>{id}</code>)}
  </div>;
}

type Backlinks = { replacedBy: string[]; adoptedBy: string[]; related: string[] };

function recordStatus(status: string | null, locale: 'ja' | 'en') {
  return status && (recordLabels[status as keyof typeof recordLabels]?.[locale] ?? status);
}

function ActivityCard({ entry, labels, actor, locale, backlinks, onFindFile, onSelect, onOpenConversation }: {
  entry: ProjectActivityEntry;
  labels: ReadonlyMap<string, string>;
  actor?: string;
  locale: 'ja' | 'en';
  backlinks?: Backlinks;
  onFindFile?(path: string): void;
  onSelect?(id: string): void;
  onOpenConversation?(agentId: string, source: string): void;
}) {
  const ja = locale === 'ja';
  const kind = ja ? ({ decision: '方針', trial: '試行', plan: '計画', record: '記録' } as Record<string, string>)[entry.kind] ?? entry.kind : entry.kind;
  const rawStatus = entry.planStatus === 'verified' && !entry.evidenceRefs.length && !entry.links.length
    ? 'missing_evidence' : entry.planStatus;
  const status = recordStatus(rawStatus, locale);
  const label = [status, backlinks?.replacedBy.length ? recordLabels.replaced[locale] : null].filter(Boolean).join(' · ');
  const conversation = entry.actor && entry.source ? { agentId: entry.actor, source: entry.source } : null;
  const delivery = entry.coordinatorDelivery;
  const deliveryLabel = delivery && ({
    pending: ja ? '統括者への配信待ち' : 'Awaiting coordinator',
    received: ja ? '統括者が受信済み' : 'Received by coordinator',
    failed: ja ? '統括者への配信を要確認' : 'Coordinator delivery needs attention',
  }[delivery.status]);
  const related = [...new Set([...(entry.related ?? []), ...(backlinks?.related ?? [])])];
  return <article className="project-record-card" id={onSelect ? undefined : `project-record-${entry.id}`} tabIndex={-1}>
    <header><span>{kind}</span>{label && <b>{label}</b>}</header>
    <h3>{entry.title}</h3>
    {deliveryLabel && <p className="project-record-details">{deliveryLabel}</p>}
    {delivery?.summary && <p className="project-record-details">{delivery.summary}</p>}
    {entry.details && <p className="project-record-details">{entry.details}</p>}
    {(actor || entry.createdAt) && <div className="project-record-attribution">
      {actor && <span>{actor}</span>}
      {entry.createdAt && <time dateTime={entry.createdAt}>{entry.createdAt.slice(0, 10)}</time>}
    </div>}
    <RecordReferences label={ja ? '関連する計画・記録' : 'Related plans & records'} ids={related} labels={labels} onSelect={onSelect} />
    <RecordReferences label={ja ? '採用した案' : 'Adopts'} ids={entry.adopts ?? []} labels={labels} onSelect={onSelect} />
    <RecordReferences label={ja ? '採用した方針' : 'Adopted by'} ids={backlinks?.adoptedBy ?? []} labels={labels} onSelect={onSelect} />
    <RecordReferences label={ja ? '見直した方針・試行' : 'Revises'} ids={entry.supersedes} labels={labels} onSelect={onSelect} />
    <RecordReferences label={ja ? '後継の記録' : 'Superseded by'} ids={backlinks?.replacedBy ?? []} labels={labels} onSelect={onSelect} />
    {(entry.source || delivery || entry.evidenceRefs.length > 0 || entry.links.length > 0) && <details className="project-record-provenance">
      <summary>{ja ? '根拠を見る' : 'Show sources'}</summary>
      {delivery && <blockquote>{delivery.quote}</blockquote>}
      <div className="project-record-evidence">
        {conversation && onOpenConversation
          ? <button type="button" onClick={() => onOpenConversation(conversation.agentId, conversation.source)}>
            {ja ? '元の会話を開く' : 'Open source conversation'}
          </button>
          : entry.source && <code title={ja ? '会話の参照ID' : 'Conversation reference'}>{entry.source}</code>}
        {[...new Set(entry.evidenceRefs)].map(ref => onFindFile
          ? <button key={ref} type="button" onClick={() => onFindFile(ref)}><FileText aria-hidden="true" />{ref}</button>
          : <code key={ref}>{ref}</code>)}
      </div>
      {entry.links.length > 0 && <footer>{entry.links.map((link) => <a key={`${link.href}:${link.label}`} href={link.href} target="_blank" rel="noreferrer">{link.label}<ExternalLink aria-hidden="true" /></a>)}</footer>}
    </details>}
  </article>;
}

const noRequests: AssistantRequestItem[] = [];

export function ProjectMapPanel({ snapshot, locale, requests = noRequests, plansLoading, plansUnavailable, requestsVerified = true, observation,
  fileSearch, onClearFileSearch, onFindFile, recordTarget, onOpenConversation }: ProjectMapPanelProps) {
  const [mode, setMode] = useState<'map' | 'records'>(fileSearch ? 'records' : 'map');
  useEffect(() => { if (fileSearch) setMode('records'); }, [fileSearch]);
  useEffect(() => { if (recordTarget) setMode('map'); }, [recordTarget]);
  const openFile = onFindFile && ((path: string) => {
    setMode('records');
    onFindFile(path);
  });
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
  const card = (entry: ProjectActivityEntry, select?: (id: string) => void) => <ActivityCard key={entry.id} entry={entry} labels={labels}
    actor={entry.actor ? actors.get(entry.actor) ?? entry.actor : undefined} locale={locale}
    backlinks={backlinks.get(entry.id)} onFindFile={openFile} onSelect={select} onOpenConversation={onOpenConversation} />;
  const confirmed = requests.filter(request => request.status === 'confirmed');
  const decisionNotes = requests.filter(request => request.status !== 'withdrawn' && request.decisions.trim() &&
    !activities.some(entry => entry.source === request.sourceMessageId && entry.title.trim() === request.decisions.trim()));
  const planRecords = activities.filter(entry => entry.kind === 'plan').reverse();
  const recordEntries = activities.filter(entry => entry.kind !== 'plan').reverse();

  const records = mode === 'records' && <div className="project-map-panel">
    <section className="project-plan-column" aria-labelledby="project-plan-title">
      <header><h2 id="project-plan-title">{ja ? '計画と作業' : 'Plan & work'}</h2></header>
      {plansUnavailable && <p className="project-map-empty" role="status">{ja ? '依頼の計画を取得できませんでした。' : 'The request plans could not be loaded.'}</p>}
      {confirmed.length === 0 && snapshot.phases.length === 0 && snapshot.tasks.length === 0 && planRecords.length === 0
        ? !plansUnavailable && <p className="project-map-empty">{plansLoading ? (ja ? '計画を読み込み中…' : 'Loading plans…') : (ja ? '計画はまだありません。' : 'No plans yet.')}</p>
        : <div className="project-plan-list">
        {planRecords.map(entry => card(entry))}
        {confirmed.map(item => <article key={item.id}><h3>{item.title}</h3>
          {item.planning ? <AssignmentPlan item={item} ja={ja} verified={requestsVerified} onOpenArtifact={openFile} /> : <p>{ja ? '依頼受付済み' : 'Request received'}</p>}
        </article>)}
        {snapshot.phases.map((phase) => <article key={phase.id}><span>{phase.status}</span><h3>{phase.title}</h3>{phase.summary && <p>{phase.summary}</p>}<small>{phase.completedItemCount}/{phase.itemCount}</small></article>)}
        {snapshot.tasks.map((task) => <article key={task.id} className="is-task"><span>{task.state}</span><h3>{task.title}</h3>{task.progressSummary && <p>{task.progressSummary}</p>}</article>)}
      </div>}
    </section>
    <section className="project-files-column" aria-labelledby="project-files-title">
      <header><h2 id="project-files-title">{ja ? 'ファイルツリー' : 'File tree'}</h2></header>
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
      {recordEntries.map(entry => card(entry))}
      {decisionNotes.map(request => <article className="project-record-card" key={request.id}>
        <header><span>{request.status === 'draft' ? (ja ? '相談メモ' : 'Discussion note') : (ja ? '依頼の決定事項' : 'Request decisions')}</span></header>
        <h3>{request.title}</h3><p>{request.decisions}</p>
        <details className="project-record-provenance"><summary>{ja ? '根拠を見る' : 'Show sources'}</summary><code>{request.sourceMessageId}</code></details>
      </article>)}
    </aside>
  </div>;

  return <div className="project-map-shell">
    <nav className="project-map-modes" aria-label={ja ? 'プロジェクトマップの表示' : 'Project map view'}>
      <button type="button" aria-pressed={mode === 'map'} onClick={() => setMode('map')}>{ja ? '計画マップ' : 'Plan map'}</button>
      <button type="button" aria-pressed={mode === 'records'} onClick={() => setMode('records')}>{ja ? 'ファイルと記録' : 'Files & records'}</button>
    </nav>
    <div>{observation}</div>
    <div hidden={mode !== 'map'} className="project-map-visual-content">
      {plansUnavailable && <p className="visual-plan-scope" role="status">{ja ? '依頼の計画を取得できませんでした。' : 'The request plans could not be loaded.'}</p>}
      <VisualPlanMap snapshot={snapshot} requests={requests} requestsVerified={requestsVerified} locale={locale} recordTarget={recordTarget} visible={mode === 'map'}
        renderRecord={card} onFindFile={openFile} onOpenConversation={onOpenConversation} />
    </div>
    {records}
  </div>;
}

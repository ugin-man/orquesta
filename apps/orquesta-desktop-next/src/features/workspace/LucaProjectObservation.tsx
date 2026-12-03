import { useCallback, useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import type { ApplicationStore } from '../../application/store';
import { compareExactText } from '../../domain/exact-order';
import type { ProjectActivityEntry, WorkspaceSnapshot } from '../../domain/models';

interface TestInventory { count: number; paths?: string[]; }
interface TrialReview { decision: ProjectActivityEntry; trial: ProjectActivityEntry; }

const LUCA_ID = 'orquesta-admin';

function latestTrialReview(activities: readonly ProjectActivityEntry[]): TrialReview | null {
  const records = activities.filter(entry => entry.source && (entry.planStatus === null || entry.planStatus === 'agreed'));
  const decisions = new Map(records.filter(entry => entry.kind === 'decision').map(entry => [entry.id, entry]));
  const resolvedTrials = new Set<string>();
  const replacedByDecision = new Set<string>();
  for (const entry of records) {
    if (entry.kind !== 'decision' && entry.kind !== 'trial') continue;
    if (entry.kind === 'decision') {
      for (const id of entry.adopts ?? []) resolvedTrials.add(id);
    }
    for (const id of entry.supersedes) {
      resolvedTrials.add(id);
      if (entry.kind === 'decision') replacedByDecision.add(id);
    }
  }
  records.sort((left, right) => compareExactText(right.createdAt ?? '', left.createdAt ?? '') || compareExactText(right.id, left.id));
  for (const trial of records) {
    if (trial.kind !== 'trial' || resolvedTrials.has(trial.id) || !(trial.evidenceRefs.length || trial.links.length)) continue;
    for (const id of trial.supersedes) {
      const decision = decisions.get(id);
      if (decision && !replacedByDecision.has(id)) return { trial, decision };
    }
  }
  return null;
}

function reviewedTrials(key: string, root: string): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (saved?.root === root && Array.isArray(saved.ids)) {
      return saved.ids.filter((id: unknown): id is string => typeof id === 'string');
    }
  } catch { /* Keep the acknowledgment in memory when storage is unavailable. */ }
  return [];
}

function trialReviewContext({ decision, trial }: TrialReview, ja: boolean): string {
  const evidence = [...new Set([...trial.evidenceRefs, ...trial.links.map(link => link.href)])].slice(0, 4);
  const describe = (record: ProjectActivityEntry) => `${JSON.stringify(record.title)} (${record.id}, ${ja ? '記録元' : 'source'} ${record.source})`;
  return [
    ja
      ? '記録された試行結果を踏まえ、以前の方針を維持するか更新するか、根拠を確認して提案してください。'
      : 'Review the evidence from this recorded trial and recommend whether to keep or revise the previous decision.',
    `${ja ? '以前の方針' : 'Previous decision'}\n${describe(decision)}`,
    `${ja ? '試行結果' : 'Trial result'}\n${describe(trial)}`,
    ja ? '試行の根拠' : 'Trial evidence',
    ...evidence.map(ref => `- ${ref}`),
  ].join('\n');
}

function baselineFor(key: string, projectRoot: string): TestInventory | null {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (saved?.root && saved.root !== projectRoot) return null;
    const count = typeof saved === 'number' ? saved : saved?.count ?? saved?.baseline;
    if (Number.isSafeInteger(count) && count >= 0) {
      const paths = saved?.paths;
      return { count, paths: Array.isArray(paths) && paths.length === count && paths.every(path => typeof path === 'string') ? paths : undefined };
    }
  } catch { /* The observation still works with storage disabled. */ }
  return null;
}

export function LucaProjectObservation({ snapshot, store, locale, openRecord, openFile }: {
  snapshot: WorkspaceSnapshot; store: Pick<ApplicationStore, 'openSupportWithContext'>; locale: 'ja' | 'en';
  openRecord?(recordId: string): void;
  openFile?(path: string): void;
}) {
  const key = `orquesta:test-growth:${snapshot.project.id}`;
  const projectRoot = snapshot.project.rootPath;
  const reviewKey = `orquesta:luca-reviewed:${JSON.stringify([snapshot.project.id, projectRoot])}`;
  const map = snapshot.projectMap;
  const inventory = useMemo((): TestInventory | null => {
    if (map?.filesSource !== 'filesystem' || map.filesPartial || !map.testFiles) return null;
    const paths = map.files.filter(file => file.testFile).map(file => file.path).sort();
    return { count: map.testFiles.count, paths: paths.length === map.testFiles.count ? paths : undefined };
  }, [map?.files, map?.filesPartial, map?.filesSource, map?.testFiles]);
  const [baseline, setBaseline] = useState(() => baselineFor(key, projectRoot));
  const [reviewed, setReviewed] = useState(() => [...new Set([
    ...reviewedTrials(reviewKey, projectRoot),
    ...reviewedTrials(`orquesta:luca-reviewed-trials:${snapshot.project.id}`, projectRoot),
  ])]);
  const [fullDraftFor, setFullDraftFor] = useState<string | null>(null);
  const review = useMemo(() => map?.activitiesPartial ? null : latestTrialReview(map?.activities ?? []), [map?.activities, map?.activitiesPartial]);
  const remember = useCallback((value: TestInventory) => {
    setBaseline(value);
    try { localStorage.setItem(key, JSON.stringify({ ...value, root: projectRoot })); } catch { /* Keep the in-memory inventory. */ }
  }, [key, projectRoot]);
  useEffect(() => {
    if (!inventory) return;
    if (!baseline || inventory.count < baseline.count || (inventory.count === baseline.count && inventory.paths &&
      (!baseline.paths || inventory.paths.some((path, index) => path !== baseline.paths?.[index])))) remember(inventory);
  }, [inventory, baseline, remember]);
  if (snapshot.project.status === 'offline' || !snapshot.agents.some(agent => agent.id === LUCA_ID)) return null;
  const ja = locale === 'ja';
  const acknowledge = (id: string) => {
    const ids = [...new Set([...reviewed, id])];
    setReviewed(ids);
    try { localStorage.setItem(reviewKey, JSON.stringify({ root: projectRoot, ids })); } catch { /* Keep the in-memory acknowledgment. */ }
  };
  let notice: { id: string; text: string; title?: string; context: string[]; acknowledge: () => void; };
  const insight = snapshot.projectInsight;
  const evidence = insight?.evidence.flatMap(ref => {
    if (ref.kind === 'record') {
      const record = map?.activities.find(entry => entry.id === ref.recordId);
      return record ? [{
        label: record.title,
        citation: [
          JSON.stringify(record.title),
          `(${[record.id, record.createdAt?.slice(0, 10)].filter(Boolean).join(', ')})`,
          record.details && JSON.stringify(record.details.slice(0, 480)),
        ].filter(Boolean).join(' '),
        open: openRecord && (() => openRecord(record.id)),
      }] : [];
    }
    const change = ref.change === 'added' ? (ja ? '追加' : 'Added') : (ja ? '削除' : 'Removed');
    const label = `${change} · ${ref.path}`;
    return [{ label, citation: label, open: ref.change === 'added' && openFile ? () => openFile(ref.path) : undefined }];
  }) ?? [];
  const showInsight = insight && !reviewed.includes(insight.id) && evidence.length === insight.evidence.length;
  if (showInsight) {
    const copy = insight[locale];
    notice = {
      id: insight.id, text: copy.title, title: copy.whyNow,
      context: [[copy.question, copy.whyNow, ...evidence.map(item => `- ${item.citation}`)].join('\n')],
      acknowledge: () => acknowledge(insight.id),
    };
  } else if (review && !reviewed.includes(review.trial.id)) {
    notice = {
      id: review.trial.id,
      text: ja ? '試行結果を受けて、以前の方針を見直しますか？' : 'Review the previous decision in light of this trial?',
      title: review.trial.title,
      context: [trialReviewContext(review, ja)],
      acknowledge: () => acknowledge(review.trial.id),
    };
  } else if (inventory && baseline && inventory.count > baseline.count) {
    const observation = ja ? `テストファイルが ${baseline.count} 件から ${inventory.count} 件に増えました。` : `Test files increased from ${baseline.count} to ${inventory.count}.`;
    const previous = new Set(baseline.paths);
    const added = baseline.paths ? inventory.paths?.filter(path => !previous.has(path)).slice(0, 5) : undefined;
    const examples = added?.length ? '\n' + (ja ? '追加されたファイルの例' : 'Examples of new files') + '\n' + added.map(path => '- ' + path).join('\n') : '';
    const question = observation + (ja ? ' テストの役割を見て、整理するとよいところがあれば教えて。' : ' Look at what these tests cover and suggest any useful consolidation.');
    notice = {
      id: `test-growth:${baseline.count}:${inventory.count}`,
      text: observation,
      context: examples ? [question + examples, question] : [question],
      acknowledge: () => remember(inventory),
    };
  } else {
    return null;
  }
  function discuss() {
    for (const context of notice.context) {
      const result = store.openSupportWithContext(snapshot.project.id, LUCA_ID, context);
      if (result === 'opened') {
        notice.acknowledge();
        setFullDraftFor(null);
        return;
      }
      if (result === 'unavailable') return;
    }
    setFullDraftFor(notice.id);
  }
  return <aside className="luca-project-observation" aria-label={ja ? 'Lucaのプロジェクト観察' : 'Project observation from Luca'}>
    <span><b>Luca</b>{notice.text}{notice.title && <small className={showInsight ? 'luca-observation-reason' : 'luca-observation-source'}>{notice.title}</small>}</span>
    <button type="button" onClick={discuss}>{ja ? 'ルカに相談' : 'Discuss with Luca'}</button>
    <button type="button" className="observation-dismiss" aria-label={ja ? '観察を閉じる' : 'Dismiss observation'} onClick={notice.acknowledge}><X aria-hidden="true" /></button>
    {showInsight && <details key={insight.id} className="luca-observation-evidence">
      <summary>{ja ? '根拠を開く' : 'Open evidence'}</summary>
      <ul>{evidence.map(item => <li key={item.citation}>{item.open
        ? <button type="button" onClick={item.open}>{item.label}</button>
        : item.label}</li>)}</ul>
    </details>}
    {fullDraftFor === notice.id && <small role="status">{ja ? 'Lucaの下書きを短くすると、相談内容を追加できます。' : 'Shorten your Luca draft to make room for the observation.'}</small>}
  </aside>;
}

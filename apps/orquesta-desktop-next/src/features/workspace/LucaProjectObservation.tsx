import { useCallback, useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import type { ApplicationStore } from '../../application/store';
import type { WorkspaceSnapshot } from '../../domain/models';
import { fitsMessageTextPolicy } from '../../domain/validation';

interface TestInventory { count: number; paths?: string[]; }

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

export function LucaProjectObservation({ snapshot, store, locale }: {
  snapshot: WorkspaceSnapshot; store: Pick<ApplicationStore, 'getState' | 'openSupport' | 'setSupportDraft'>; locale: 'ja' | 'en';
}) {
  const key = `orquesta:test-growth:${snapshot.project.id}`;
  const map = snapshot.projectMap;
  const inventory = useMemo((): TestInventory | null => {
    if (map?.filesSource !== 'filesystem' || map.filesPartial || !map.testFiles) return null;
    const paths = map.files.filter(file => file.testFile).map(file => file.path).sort();
    return { count: map.testFiles.count, paths: paths.length === map.testFiles.count ? paths : undefined };
  }, [map?.files, map?.filesPartial, map?.filesSource, map?.testFiles]);
  const projectRoot = snapshot.project.rootPath;
  const [baseline, setBaseline] = useState(() => baselineFor(key, projectRoot));
  const [draftFull, setDraftFull] = useState(false);
  const remember = useCallback((value: TestInventory) => {
    setBaseline(value);
    try { localStorage.setItem(key, JSON.stringify({ ...value, root: projectRoot })); } catch { /* Keep the in-memory inventory. */ }
  }, [key, projectRoot]);
  useEffect(() => {
    if (!inventory) return;
    if (!baseline || inventory.count < baseline.count || (inventory.count === baseline.count && inventory.paths &&
      (!baseline.paths || inventory.paths.some((path, index) => path !== baseline.paths?.[index])))) remember(inventory);
  }, [inventory, baseline, remember]);
  if (!inventory || !baseline || inventory.count <= baseline.count) return null;
  const ja = locale === 'ja';
  const observation = ja ? `テストファイルが ${baseline.count} 件から ${inventory.count} 件に増えました。` : `Test files increased from ${baseline.count} to ${inventory.count}.`;
  function discuss() {
    if (store.getState().selectedProjectId !== snapshot.project.id || !inventory || !baseline) return;
    if (store.getState().supportAgentId !== 'orquesta-admin') store.openSupport('orquesta-admin');
    const { supportDraft: draft, supportAgentId } = store.getState();
    if (supportAgentId !== 'orquesta-admin') return;
    const previous = new Set(baseline.paths);
    const added = baseline.paths ? inventory.paths?.filter(path => !previous.has(path)).slice(0, 5) : undefined;
    const examples = added?.length ? '\n' + (ja ? '追加されたファイルの例' : 'Examples of new files') + '\n' + added.map(path => '- ' + path).join('\n') : '';
    const question = observation + (ja ? ' テストの役割を見て、整理するとよいところがあれば教えて。' : ' Look at what these tests cover and suggest any useful consolidation.');
    for (const text of [question + examples, question]) {
      if (!draft.includes(text)) {
        const next = draft ? `${draft}\n\n${text}` : text;
        if (!fitsMessageTextPolicy(next)) continue;
        store.setSupportDraft(next);
      }
      remember(inventory);
      setDraftFull(false);
      return;
    }
    setDraftFull(true);
  }
  return <aside className="luca-project-observation" aria-label={ja ? 'Lucaのプロジェクト観察' : 'Project observation from Luca'}>
    <span><b>Luca</b>{observation}</span>
    {snapshot.agents.some(agent => agent.id === 'orquesta-admin') && <button type="button" onClick={discuss}>{ja ? 'ルカに相談' : 'Discuss with Luca'}</button>}
    {draftFull && <small role="status">{ja ? '相談の下書きがいっぱいです。' : 'The consultation draft is full.'}</small>}
    <button type="button" className="observation-dismiss" aria-label={ja ? '閉じる' : 'Dismiss'} onClick={() => remember(inventory)}><X aria-hidden="true" /></button>
  </aside>;
}

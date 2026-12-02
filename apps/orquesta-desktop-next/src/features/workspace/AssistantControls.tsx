import { useEffect, useRef, useState } from 'react';
import { SlidersHorizontal, ListTodo, X } from 'lucide-react';
import type { ApplicationStore } from '../../application/store';
import { isP3Specialist, type ConversationRoleId, type AssistantContextView, type AssistantRequestItem } from '../../domain/models';
import { AssignmentPlan, requestInFlight } from './AssignmentPlan';

const errorText = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes('assistant_context_conflict')) return '別の場所で指示が更新されています。入力は残しています。「最新を読み込む」で比較してから保存してください。';
  if (text.includes('intake_revision_conflict')) return '会話側で依頼が更新されました。最新の依頼を読み込んでください。';
  return text;
};

export function AssistantControls({ store, locale, agentId = 'p3-assistant' }: { store: ApplicationStore; locale: 'ja' | 'en'; agentId?: ConversationRoleId }) {
  const [tab, setTab] = useState<'instructions' | 'requests' | null>(null);
  const [context, setContext] = useState<AssistantContextView | null>(null);
  const [text, setText] = useState('');
  const [requests, setRequests] = useState<AssistantRequestItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [externalText, setExternalText] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const ja = locale === 'ja';
  const specialist = isP3Specialist(agentId);
  const dirty = context !== null && text !== context.instructions.text;

  useEffect(() => {
    if (!tab) return;
    let current = true;
    dialog.current?.showModal();
    setBusy(true); setError(null); setExternalText(null);
    const load = tab === 'instructions'
      ? store.assistantContext({ action: 'read', targetAgentId: agentId }).then(value => { if (current) { setContext(value); setText(value.instructions.text); } })
      : store.assistantRequests().then(value => { if (current) setRequests(value); });
    void load.catch(error => { if (current) setError(errorText(error)); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; dialog.current?.close(); };
  }, [tab, store, agentId]);

  useEffect(() => {
    if (tab !== 'requests' || busy || !requests.some(requestInFlight)) return;
    let current = true;
    const timer = window.setTimeout(() => { void store.assistantRequests().then(value => { if (current) setRequests(value); })
      .catch(error => { if (current) setError(errorText(error)); }); }, 2000);
    return () => { current = false; window.clearTimeout(timer); };
  }, [tab, busy, requests, store]);

  const close = () => {
    if (busy) return;
    if (dirty && tab === 'instructions' && !window.confirm(ja ? '保存していない変更を破棄しますか？' : 'Discard unsaved changes?')) return;
    setTab(null);
  };
  const refresh = async () => {
    setBusy(true); setError(null);
    try {
      if (tab === 'instructions') {
        const value = await store.assistantContext({ action: 'read', targetAgentId: agentId });
        // Keep the user's unsaved text for comparison after an external edit.
        setContext(value);
        if (!dirty) { setText(value.instructions.text); setExternalText(null); }
        else if (value.instructions.revision !== context?.instructions.revision) setExternalText(value.instructions.text);
      } else setRequests(await store.assistantRequests());
    } catch (error) { setError(errorText(error)); } finally { setBusy(false); }
  };
  const updateStatus = async (item: AssistantRequestItem, status: AssistantRequestItem['status']) => {
    setBusy(true); setError(null);
    try {
      setRequests(await store.assistantRequests({ operationId: crypto.randomUUID(), requestId: item.id,
        expectedRevision: item.revision, status, title: item.title, scope: item.scope, decisions: item.decisions,
        openQuestions: item.openQuestions, targetFlow: item.targetFlow, executionMode: item.executionMode,
        authorizationQuote: status === 'confirmed' ? (ja ? 'この内容で依頼を確定' : 'Confirm this request') : null }));
    } catch (error) { setError(errorText(error)); } finally { setBusy(false); }
  };

  return <>
    <div className="assistant-controls">
      <span>{specialist ? (ja ? '専門家' : 'Specialist') : agentId === 'p3-coordinator' ? (ja ? '統括者' : 'Coordinator') : (ja ? '相談' : 'Discussion')}</span>
      <button type="button" onClick={() => setTab('instructions')}><SlidersHorizontal size={14} aria-hidden="true" />{ja ? '個別指示' : 'Instructions'}</button>
      {!specialist && <button type="button" onClick={() => setTab('requests')}><ListTodo size={14} aria-hidden="true" />{ja ? '依頼と結果' : 'Requests and results'}</button>}
    </div>
    <dialog ref={dialog} className="assistant-dialog" onCancel={event => { event.preventDefault(); close(); }}>
      <header><h2>{tab === 'instructions' ? (specialist ? (ja ? '専門家への個別指示' : 'Specialist instructions') : agentId === 'p3-coordinator' ? (ja ? '統括者への個別指示' : 'Coordinator instructions') : (ja ? 'アシスタントへの個別指示' : 'Assistant instructions')) : (ja ? '依頼と結果' : 'Requests and results')}</h2>
        <button type="button" aria-label={ja ? '閉じる' : 'Close'} disabled={busy} onClick={close}><X size={18} /></button></header>
      {error && <p className="assistant-error" role="alert">{error}</p>}
      {tab === 'instructions' ? <>
        <p>{ja ? 'この担当にいつも守ってほしいこと。空のままでも使えます。保存後、次に始まる応答から適用されます。' : 'Guidance for this assistant. It can stay empty. Changes apply to the next response, not one already running.'}</p>
        {context && <>
          <label htmlFor="assistant-instructions">{ja ? 'いつも守ってほしいこと' : 'What the assistant should keep in mind'}</label>
          <textarea id="assistant-instructions" value={text} spellCheck={false} disabled={busy} onChange={event => setText(event.target.value)} placeholder={ja ? '例：結論を先に、簡潔な日本語で話す。' : 'For example: Lead with the conclusion and keep replies concise.'} />
          {externalText !== null && <details open className="assistant-external-comparison"><summary>{ja ? '外部で保存された内容（入力欄の内容は残しています）' : 'Externally saved text (your draft is preserved)'}</summary>
            <pre>{externalText || (ja ? '空のファイル' : 'Empty file')}</pre>
          </details>}
          <div className="assistant-instruction-state" role="status">
            {context.instructions.status === 'missing' ? (ja ? 'ファイルがありません。保存すると作り直します。' : 'The file is missing. Save to recreate it.')
              : dirty ? (ja ? '未保存' : 'Unsaved')
              : ({ not_started: ja ? '保存済み · 最初の応答で適用' : 'Saved · not used yet', applied: ja ? 'この保存版を会話に適用済み' : 'Saved revision applied', next_turn: ja ? '保存済み · 次の応答から適用' : 'Saved · applies next response', missing: ja ? 'ファイルがありません' : 'File missing' })[context.applicationState]}
          </div>
          <details><summary>{ja ? '読込み元と適用版' : 'Sources and revisions'}</summary>
            <p>{ja ? '保存版' : 'Saved'}: {context.savedRevision?.slice(0, 12) ?? '—'} / {ja ? '適用版' : 'Applied'}: {context.appliedRevision?.slice(0, 12) ?? '—'}</p>
            {context.sources.map(source => <div key={source.path}><code>{source.path}</code> · {source.status === 'missing' ? 'missing' : `${source.bytes} B`}</div>)}
            <p>{ja ? 'これは最初に渡す文脈です。他の関連ファイルも読めます。権限や役割の境界は個別指示では変更できません。' : 'These are starting sources, not a reading allowlist. Instructions cannot change runtime permissions.'}</p>
          </details>
        </>}
        <footer><button type="button" disabled={busy} onClick={() => void refresh()}>{ja ? '最新を読み込む' : 'Reload latest'}</button>
          <button type="button" className="assistant-primary" disabled={busy || !context} onClick={() => {
            if (!context) return; setBusy(true); setError(null);
            void store.assistantContext({ action: 'save', targetAgentId: agentId, text, expectedRevision: context.instructions.revision })
              .then(value => { setContext(value); setExternalText(null); }).catch(error => setError(errorText(error))).finally(() => setBusy(false));
          }}>{ja ? '保存' : 'Save'}</button></footer>
      </> : <>
        <p>{ja ? '実行を任せた依頼は、統括者が専門家へ渡し、戻ってきた結果を確認します。相談や担当案だけの依頼は実行しません。' : 'Entrusted work goes through the coordinator to a specialist, then returns for review. Discussions and plan-only requests do not start work.'}</p>
        <div className="assistant-request-list">
          {!busy && requests.length === 0 && <p className="assistant-empty">{ja ? '依頼はまだありません。まずは普通に相談してください。' : 'No requests yet. Start with an ordinary discussion.'}</p>}
          {requests.map(item => <article key={item.id}>
            <header><h3>{item.title}</h3><span data-status={item.status}>{item.status === 'draft' ? (ja ? '下書き' : 'Draft') : item.status === 'confirmed' ? (ja ? '依頼済み' : 'Entrusted') : (ja ? '取り下げ' : 'Withdrawn')}</span></header>
            <p>{item.scope}</p>
            {item.decisions && <p><small>{ja ? '決めたこと' : 'Decisions'}</small>{item.decisions}</p>}
            {item.openQuestions && <p><small>{ja ? '未決定' : 'Open questions'}</small>{item.openQuestions}</p>}
            {item.planning && <AssignmentPlan item={item} ja={ja} />}
            <details><summary>{ja ? '依頼の参照情報' : 'Request references'}</summary>
              <p>{item.id} · r{item.revision}</p><p>{item.targetFlow || (ja ? '流れは未割当' : 'Flow not assigned')}</p>
              {item.authorizationQuote && <blockquote>{item.authorizationQuote}</blockquote>}
              <code>{item.sourceMessageId}</code>
            </details>
            <footer>{item.status === 'draft' && <button type="button" disabled={busy} onClick={() => void updateStatus(item, 'confirmed')}>{ja ? 'この内容で確定' : 'Confirm this scope'}</button>}
              {item.status === 'confirmed' && (!item.planning || ['failed', 'superseded'].includes(item.planning.state)) && <button type="button" disabled={busy} onClick={() => {
                setBusy(true); setError(null); void store.startAssignmentPlanning(item).then(setRequests)
                  .catch(error => setError(errorText(error))).finally(() => setBusy(false));
              }}>{item.planning?.state === 'failed' ? (ja ? '担当案を再作成' : 'Retry proposal') : (ja ? '担当案を作る' : 'Prepare proposal')}</button>}
              {item.status !== 'withdrawn' && <button type="button" disabled={busy} onClick={() => void updateStatus(item, 'withdrawn')}>{ja ? '取り下げる' : 'Withdraw'}</button>}</footer>
          </article>)}
        </div>
        <footer><button type="button" disabled={busy} onClick={() => void refresh()}>{ja ? '最新を読み込む' : 'Reload latest'}</button></footer>
      </>}
      {busy && <span className="assistant-loading" role="status">{ja ? '読み書きしています…' : 'Updating…'}</span>}
    </dialog>
  </>;
}

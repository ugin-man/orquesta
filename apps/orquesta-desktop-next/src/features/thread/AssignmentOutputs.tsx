import { useState } from 'react';
import type { ApplicationStore } from '../../application/store';
import type { AssignmentArtifactRef, ConversationMessage } from '../../domain/models';

function Artifact({ artifact, store, ja }: {
  artifact: AssignmentArtifactRef;
  store: ApplicationStore;
  ja: boolean;
}) {
  const [preview, setPreview] = useState<{ text: string } | { error: string } | 'loading' | null>(null);
  const toggle = async () => {
    if (preview && typeof preview === 'object' && 'text' in preview) {
      setPreview(null);
      return;
    }
    setPreview('loading');
    try {
      setPreview(await store.readAssignmentArtifact(artifact));
    } catch (error) {
      setPreview({ error: error instanceof Error ? error.message : String(error) });
    }
  };
  const open = preview !== null && typeof preview === 'object' && 'text' in preview;
  const action = open ? (ja ? '閉じる' : 'Close') : (ja ? '開く' : 'Open');
  return <li>
    <button type="button" aria-expanded={open} aria-label={`${action} ${artifact.path}`}
      className="assignment-artifact-button" disabled={preview === 'loading'} onClick={() => void toggle()}>
      <code>{artifact.path}</code> <span>{action}</span>
    </button>
    {preview === 'loading' && <p role="status">{ja ? '成果を読み込み中…' : 'Loading artifact…'}</p>}
    {open && <pre className="assignment-artifact-preview" tabIndex={0}>{preview.text || (ja ? '空のファイル' : 'Empty file')}</pre>}
    {preview && typeof preview === 'object' && 'error' in preview && <p role="status">
      {ja ? '成果を開けませんでした。' : 'Could not open the artifact.'} {preview.error}
    </p>}
  </li>;
}

export function AssignmentOutputs({ result, store, locale, agentIds }: {
  result: NonNullable<ConversationMessage['orchestration']>;
  store: ApplicationStore;
  locale: 'ja' | 'en';
  agentIds: ReadonlySet<string>;
}) {
  const ja = locale === 'ja';
  const outputs = result.outputs ?? [];
  if (!outputs.length) return null;
  return <details className="message-result-details">
    <summary>{ja ? '成果物と確認内容' : 'Artifacts and checks'}</summary>
    {result.work?.usage && <p>{ja
      ? `作業 ${result.work.usage.workTurns}回 · 結果確認 ${result.work.usage.reviewTurns}回 · 修正 ${result.work.usage.revisions}回`
      : `Work turns: ${result.work.usage.workTurns} · Reviews: ${result.work.usage.reviewTurns} · Revisions: ${result.work.usage.revisions}`}</p>}
    {outputs.map(output => <section key={`${output.executionId}:${output.attempt}`}>
      <h4>{output.title}</h4>
      <p>{output.agentLabel} · {output.accepted ? (ja ? '統括者が確認済み' : 'Reviewed by coordinator')
        : (ja ? '専門家からの提出' : 'Submitted by specialist')}</p>
      {output.artifacts.length > 0 && <ul>{output.artifacts.map(file => <Artifact key={file.path} store={store} ja={ja}
        artifact={{ executionId: output.executionId, attempt: output.attempt, path: file.path }} />)}</ul>}
      {output.checks.length > 0 && <ul>{output.checks.map((check, index) => <li key={index}>{check}</li>)}</ul>}
      {agentIds.has(output.agentId) && <button type="button" onClick={() => store.selectAgent(output.agentId)}>
        {ja ? `${output.agentLabel}と話す` : `Talk to ${output.agentLabel}`}
      </button>}
    </section>)}
  </details>;
}

import type { AssistantRequestItem } from '../../domain/models';

type Execution = NonNullable<AssistantRequestItem['execution']>;
type Evidence = Pick<NonNullable<Execution['result']>, 'artifacts' | 'checks'>;

export function EvidenceList({ evidence, ja, onOpenArtifact }: { evidence: Evidence; ja: boolean; onOpenArtifact?: (path: string) => void }) {
  return <>
    {evidence.artifacts.length > 0 && <ul>{evidence.artifacts.map(file => <li key={file.path}>
      {onOpenArtifact
        ? <button type="button" title={ja ? 'ファイルツリーで探す' : 'Find in file tree'} onClick={() => onOpenArtifact(file.path)}><code>{file.path}</code></button>
        : <code>{file.path}</code>}
    </li>)}</ul>}
    {evidence.checks.length > 0 && <ul>{evidence.checks.map((check, index) => <li key={index}>{check}</li>)}</ul>}
  </>;
}

export function WorkEvidence({ work, ja, onOpenArtifact }: { work: Execution; ja: boolean; onOpenArtifact?: (path: string) => void }) {
  const steps = work.stepProgress?.steps.flatMap(step => step.evidence ? [{ ...step, evidence: step.evidence }] : []) ?? [];
  if (!work.result && !steps.length) return null;
  return <details className="message-result-details">
    <summary>{ja ? '成果物と確認内容' : 'Artifacts and checks'}</summary>
    {work.usage && <p className="message-sender">{ja
      ? `作業 ${work.usage.workTurns}回 · 結果確認 ${work.usage.reviewTurns}回 · 修正 ${work.usage.revisions}回`
      : `Work turns: ${work.usage.workTurns} · Reviews: ${work.usage.reviewTurns} · Revisions: ${work.usage.revisions}`}</p>}
    {work.result && !steps.length && <EvidenceList evidence={work.result} ja={ja} onOpenArtifact={onOpenArtifact} />}
    {steps.map(step => <section key={step.stepId}>
      {(work.stepProgress?.total ?? 0) > 1 && <strong>{step.taskTitle}</strong>}
      <EvidenceList evidence={step.evidence} ja={ja} onOpenArtifact={onOpenArtifact} />
    </section>)}
  </details>;
}

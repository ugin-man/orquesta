import type { AssignmentActivity } from '../../../../../packages/local-core/src/contracts/step-evidence';
import type { AssistantRequestItem } from '../../domain/models';
import { WorkEvidence } from './WorkEvidence';
import './assignment-plan.css';

export function assignmentActivityCopy(activity: AssignmentActivity, phase: 'work' | 'plan' | 'review' | 'revision', ja: boolean): string {
  switch (activity) {
    case 'queued': return phase === 'review' ? (ja ? '結果確認待ち' : 'Awaiting review')
      : ja ? '受付済み・開始待ち' : 'Received · waiting to start';
    case 'accepted': return ja ? '実行受理・開始待ち' : 'Turn accepted · waiting to start';
    case 'settling': return ja ? '実行終了・反映待ち' : 'Turn ended · syncing result';
    case 'unconfirmed': return ja ? '実行状況を確認中' : 'Checking execution status';
    case 'running': return phase === 'review' ? (ja ? '結果確認中' : 'Reviewing')
      : phase === 'plan' ? (ja ? '担当案を作成中' : 'Planning')
      : phase === 'revision' ? (ja ? '修正中' : 'Revising') : (ja ? '作業中' : 'Working');
  }
}

export function currentAssignmentActivity(activity: AssignmentActivity | undefined, verified: boolean) {
  return verified || activity === 'queued' ? activity : 'unconfirmed';
}

export function requestInFlight(item: AssistantRequestItem): boolean {
  if (item.status !== 'confirmed') return false;
  if (item.planning && ['queued', 'planning', 'unknown'].includes(item.planning.state)) return true;
  if (!item.execution && item.planning?.state === 'ready' && (item.planning.activity === 'running' || item.planning.activity === 'accepted')) return true;
  return item.executionMode === 'execute' && (!item.planning || item.planning.state === 'ready')
    && (!item.execution || ['preparing', 'working', 'revising', 'reviewing', 'unknown'].includes(item.execution.state));
}

export function AssignmentPlan({ item, ja, onOpenArtifact, verified = true }: { item: AssistantRequestItem; ja: boolean; onOpenArtifact?: (path: string) => void; verified?: boolean }) {
  const planning = item.planning;
  if (!planning) return null;
  const labels = ja ? { queued: '統括者へ引き継ぎ待ち', planning: '統括者が担当案を作成中', ready: '担当案ができました', failed: '担当案を受け取れませんでした', unknown: '実行状況を確認できません。重複を避けて再送していません。', superseded: '変更前の依頼に対する担当案です' }
    : { queued: 'Queued for coordinator', planning: 'Coordinator is preparing a proposal', ready: 'Assignment proposal ready', failed: 'No proposal received', unknown: 'Dispatch outcome is unknown. No duplicate has been sent.', superseded: 'This proposal belongs to an older request revision' };
  const proposal = planning.proposal;
  const activity = requestInFlight(item) ? currentAssignmentActivity(planning.activity, verified) : planning.activity;
  return <section className="assignment-plan" data-state={planning.state} aria-label={ja ? '担当案' : 'Assignment proposal'}>
    <p className="assignment-plan-state" role="status">{activity ? assignmentActivityCopy(activity, 'plan', ja) : labels[planning.state]}</p>
    {item.execution && <ExecutionResult item={item} ja={ja} onOpenArtifact={onOpenArtifact} verified={verified} />}
    {proposal && <details><summary>{ja ? '担当案を見る' : 'View assignment proposal'}</summary>
      <p>{proposal.summary}</p>
      <h4>{ja ? '完了の条件' : 'Completion criteria'}</h4><ul>{proposal.acceptanceCriteria.map((text, i) => <li key={i}>{text}</li>)}</ul>
      <h4>{ja ? '進め方' : 'Steps'}</h4>
      <ol className="assignment-steps">{proposal.steps.map(step => <li key={step.id}>
        <strong>{step.title}</strong><span>{proposal.specialists.find(person => person.id === step.specialistId)?.title}</span>
        <p>{step.description}</p>
        {step.dependsOn.length > 0 && <small>{ja ? '先に必要：' : 'Depends on: '}{step.dependsOn.map(id => proposal.steps.find(part => part.id === id)?.title ?? id).join(' / ')}</small>}
      </li>)}</ol>
      <details><summary>{ja ? '担当候補と必要な設定' : 'Specialists and required setup'}</summary>
        {proposal.specialists.map(person => <div className="assignment-specialist" key={person.id}>
          <h4>{person.title} <small>{person.existingAgentId ? (ja ? '既存担当の候補' : 'Existing candidate') : (ja ? '新しい担当が必要' : 'New specialist needed')}</small></h4>
          <p>{person.specialty}</p><p>{ja ? '推奨設定：' : 'Suggested settings: '}{person.model ?? (ja ? 'モデル未指定' : 'Model not chosen')} / {person.effort ?? (ja ? '推論レベル未指定' : 'Effort not chosen')}</p>
          {person.contextRefs.length > 0 && <p>{ja ? '最初に渡す文脈：' : 'Starting context: '}{person.contextRefs.join(' / ')}</p>}
          {person.requiredSkills.length > 0 && <p>{ja ? '必要なスキル：' : 'Required skills: '}{person.requiredSkills.join(' / ')}</p>}
          {person.requiredTools.length > 0 && <p>{ja ? '必要なツール：' : 'Required tools: '}{person.requiredTools.join(' / ')}</p>}
        </div>)}
      </details>
      {proposal.openQuestions.length > 0 && <><h4>{ja ? 'まだ決めること' : 'Open questions'}</h4><ul>{proposal.openQuestions.map((text, i) => <li key={i}>{text}</li>)}</ul></>}
    </details>}
    {planning.error && <details><summary>{ja ? '確認情報' : 'Diagnostic details'}</summary><code>{planning.error}</code></details>}
  </section>;
}

export function ExecutionResult({ item, ja, onOpenArtifact, verified = true }: { item: AssistantRequestItem; ja: boolean; onOpenArtifact?: (path: string) => void; verified?: boolean }) {
  const work = item.execution;
  const labels = ja ? { preparing: '専門家を準備中', working: '専門家が作業中', revising: '専門家が修正中', reviewing: '統括者が結果を確認中', completed: '完了 · 統括者が確認済み', needs_revision: '相談が必要', failed: '作業が止まりました', unknown: '実行状況を確認中 · 再送はしていません', cancelled: '取り下げました' }
    : { preparing: 'Preparing specialist', working: 'Specialist working', revising: 'Specialist revising', reviewing: 'Coordinator reviewing', completed: 'Completed · reviewed by coordinator', needs_revision: 'Your input is needed', failed: 'Work stopped', unknown: 'Checking delivery · not resent', cancelled: 'Withdrawn' };
  if (!work) return <p className="assignment-plan-state" role="status">{ja ? '統括者が担当を整理中' : 'Coordinator preparing assignment'}</p>;
  if (work.state === 'needs_revision' && work.haltReason !== 'user_input') labels.needs_revision = ja ? '以前の確認を再開できません' : 'Earlier review cannot be resumed';
  if (work.stepProgress) {
    const { counts, total, steps } = work.stepProgress;
    const stepLabels = { ...labels, queued: ja ? '着手待ち' : 'Queued' };
    return <><details className="execution-step-progress"><summary>{ja ? `${total} 工程のうち ${counts.completed} 件を確認済み` : `${counts.completed} of ${total} steps reviewed`}</summary>
      <ol className="assignment-steps">{steps.map(step => <li key={step.stepId}>
        <strong>{step.taskTitle}</strong><span>{step.specialistLabel} · {(step.activity || !verified) && !['completed', 'needs_revision', 'failed', 'cancelled'].includes(step.status)
          ? assignmentActivityCopy(currentAssignmentActivity(step.activity, verified)!, step.activityOwner === 'coordinator' ? 'review' : step.status === 'revising' ? 'revision' : 'work', ja) : stepLabels[step.status]}</span>
        {step.result && <p>{step.result}</p>}
      </li>)}</ol>
    </details><WorkEvidence work={work} ja={ja} onOpenArtifact={onOpenArtifact} /></>;
  }
  const summary = work.review?.summary ?? work.failure?.error ?? work.cancelled?.reason;
  return <section className="execution-result" aria-label={ja ? '作業結果' : 'Work result'}>
    <p className="assignment-plan-state" role="status">{(work.activity || !verified) && !['completed', 'needs_revision', 'failed', 'cancelled'].includes(work.state)
      ? assignmentActivityCopy(currentAssignmentActivity(work.activity, verified)!, work.activityOwner === 'coordinator' ? 'review' : work.state === 'revising' ? 'revision' : 'work', ja) : labels[work.state]}{work.registered && <> · {work.registered.title}</>}</p>
    {summary && <p>{summary}</p>}
    {!work.review && work.result?.summary && <p>{work.result.summary}</p>}
    <WorkEvidence work={work} ja={ja} onOpenArtifact={onOpenArtifact} />
  </section>;
}

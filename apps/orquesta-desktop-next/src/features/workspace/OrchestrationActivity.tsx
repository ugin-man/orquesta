import { useEffect, useState } from 'react';
import type { ApplicationState } from '../../application/state';
import type { ApplicationStore } from '../../application/store';
import type { AssistantRequestItem, ConversationMessage } from '../../domain/models';
import type { AssignmentActivity } from '../../../../../packages/local-core/src/contracts/step-evidence';
import { assignmentActivityCopy, requestInFlight } from './AssignmentPlan';

export function useOrchestrationRequests(state: ApplicationState, store: ApplicationStore, active = true) {
  const projectId = state.runtimeAuthority?.projectId;
  const generation = state.runtimeStatus?.runtimeGeneration;
  const activation = state.runtimeAuthority?.activationToken;
  const connectionRevision = state.providerConnectionRevision;
  const enabled = Boolean(active && projectId && state.snapshot?.agents.some(agent => agent.id === 'p3-assistant'));
  const phase = Object.entries(state.executions).map(([id, execution]) => `${id}:${execution.turnId}:${execution.phase}`).join('|');
  const snapshot = state.snapshot;
  const scope = JSON.stringify([projectId, generation, activation]);
  const [data, setData] = useState<{ scope?: string; connectionRevision?: number; items: AssistantRequestItem[]; error: string | null }>({ items: [], error: null });
  useEffect(() => {
    if (!enabled) return;
    let current = true, timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const items = await store.assistantRequests();
        if (!current) return;
        setData({ scope, connectionRevision, items, error: null });
        if (items.some(requestInFlight)) timer = setTimeout(() => void refresh(), 2000);
      } catch (error) {
        if (!current) return;
        setData(value => ({ scope, items: value.scope === scope ? value.items : [], error: String(error) }));
        timer = setTimeout(() => void refresh(), 5000);
      }
    };
    void refresh();
    return () => { current = false; clearTimeout(timer); };
  }, [scope, connectionRevision, enabled, phase, snapshot, store]);
  return enabled && data.scope === scope
    ? { ...data, verified: !data.error && data.connectionRevision === connectionRevision, loading: false }
    : { items: [], error: null, verified: false, loading: enabled };
}

export function mergeOrchestrationMessages(messages: ConversationMessage[], requests: AssistantRequestItem[], agentId: string): ConversationMessage[] {
  const history = requests.flatMap(item => item.conversation ?? []);
  const received = history.filter(item => item.targetAgentId === agentId);
  const projected = messages.map(message => {
    // Machine-readable review output is rendered as the coordinator's normal
    // reply, using the exact host-bound review turn, never by guessing at prose.
    const reviewMessage = message.threadId && message.turnId ? history.find(item => (item.review || item.work?.review) && item.threadId === message.threadId && item.turnId === message.turnId) : undefined;
    const review = reviewMessage?.review ?? reviewMessage?.work?.review;
    if (agentId === 'p3-coordinator' && message.role === 'agent' && review) {
      try { const value = JSON.parse(message.text); if (value.summary === review.summary && value.accepted === review.accepted)
        return { ...message, text: value.summary }; } catch { /* Normal conversation text stays unchanged. */ }
    }
    return message;
  });
  return [...projected, ...received.map<ConversationMessage>(item => ({ id: item.id,
    role: item.kind === 'result' ? 'agent' : 'user', targetAgentId: agentId, authorLabel: item.senderLabel,
    text: item.text, createdAt: item.createdAt, evidenceLabel: null, status: 'complete', orchestration: item }))];
}

export interface WorkRow {
  id: string;
  title: string;
  target: string | null;
  status: string;
  activity: AssignmentActivity;
}

export function workRows(items: AssistantRequestItem[], state: ApplicationState, verified: boolean, ja: boolean): WorkRow[] {
  const coordinator = 'p3-coordinator';
  const row = (id: string, title: string, target: string | null, activity: AssignmentActivity, phase: 'work' | 'plan' | 'review' | 'revision', attempt?: number): WorkRow => {
    const observed = !verified && activity !== 'queued' ? 'unconfirmed' : activity;
    const label = assignmentActivityCopy(observed, phase, ja);
    const status = observed === 'running' && phase === 'revision' && attempt
      ? `${label} · ${ja ? `${attempt}回目` : attempt}` : label;
    return { id, title, target, activity: observed, status };
  };
  if (!state.snapshot?.agents.some(agent => agent.id === 'p3-assistant')) return [];
  return items.filter(requestInFlight).flatMap(item => {
    const { execution, planning } = item;
    if (!execution) {
      // Planning and accepted requests stay visible without claiming a worker.
      const activity = planning?.activity ?? (!planning || ['queued', 'ready'].includes(planning.state) ? 'queued' : 'unconfirmed');
      const phase = planning?.state === 'ready' && !planning.activity ? 'work' : 'plan';
      return [row(item.id, item.title, coordinator, activity, phase)];
    }
    const steps = execution.stepProgress?.steps ?? [{
      stepId: execution.id, taskTitle: item.title, status: execution.state, taskId: execution.registered?.taskId,
      agentId: execution.registered?.agentId, activity: execution.activity, activityOwner: execution.activityOwner,
    }];
    return steps.filter(step => ['queued', 'preparing', 'working', 'revising', 'reviewing', 'unknown'].includes(step.status))
      .map(step => {
        const reviewing = step.activityOwner === 'coordinator' || step.status === 'reviewing';
        const activity = step.activity ?? (['queued', 'preparing'].includes(step.status) ? 'queued' : 'unconfirmed');
        return row(`${item.id}:${step.stepId}`, step.taskTitle, reviewing ? coordinator : step.taskId ? step.agentId ?? null : null,
          activity, reviewing ? 'review' : step.status === 'revising' ? 'revision' : 'work', execution.attempt);
      });
  }).sort((a, b) => Number(b.activity === 'running') - Number(a.activity === 'running'));
}

export function ActiveWork({ rows, state, store, ja }: { rows: WorkRow[]; state: ApplicationState; store: ApplicationStore; ja: boolean }) {
  const legacy = !state.snapshot?.agents.some(agent => agent.id === 'p3-assistant');
  const work = legacy ? (state.snapshot?.tasks ?? []).filter(task => ['queued', 'assigned', 'running', 'in_progress', 'blocked', 'needs_review', 'needs_orchestrator_review'].includes(task.state))
    .map<WorkRow>(task => ({ id: task.id, title: task.title, target: task.ownerAgentId ?? null, status: task.state, activity: 'unconfirmed' })) : rows;
  if (!work.length) return null;
  const roster = new Map(state.snapshot?.agents.map(agent => [agent.id, agent.displayName]));
  const row = (item: WorkRow) => {
    const target = item.target;
    const owner = target && roster.get(target);
    const content = <><i aria-hidden="true" /><span><strong>{item.title}</strong>{owner && <em>{owner}</em>}</span><small>{item.status}</small></>;
    return owner && target
      ? <button key={item.id} type="button" title={item.title} data-activity={item.activity} onClick={() => store.selectAgent(target)}>{content}</button>
      : <div key={item.id} className="work-row-no-target" data-activity={item.activity}>{content}</div>;
  };
  return <aside className="active-work-stack" aria-label={ja ? '進行中の仕事' : 'Active work'}>
    {work.slice(0, 3).map(row)}
    {work.length > 3 && <details><summary>{ja ? `その他 ${work.length - 3} 件` : `${work.length - 3} more`}</summary><div>{work.slice(3).map(row)}</div></details>}
  </aside>;
}

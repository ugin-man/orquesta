import { useEffect, useState } from 'react';
import type { ApplicationState } from '../../application/state';
import type { ApplicationStore } from '../../application/store';
import type { AssistantRequestItem, ConversationMessage } from '../../domain/models';
import { requestInFlight } from './AssignmentPlan';

export function useOrchestrationRequests(state: ApplicationState, store: ApplicationStore, active = true) {
  const projectId = state.runtimeAuthority?.projectId;
  const enabled = Boolean(active && projectId && state.snapshot?.agents.some(agent => agent.id === 'p3-assistant'));
  const phase = Object.entries(state.executions).map(([id, execution]) => `${id}:${execution.turnId}:${execution.phase}`).join('|');
  const snapshot = state.snapshot;
  const [data, setData] = useState<{ projectId?: string; items: AssistantRequestItem[]; error: string | null }>({ items: [], error: null });
  useEffect(() => {
    if (!enabled) return;
    let current = true, timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const items = await store.assistantRequests();
        if (!current) return;
        setData({ projectId, items, error: null });
        if (items.some(requestInFlight)) timer = setTimeout(() => void refresh(), 2000);
      } catch (error) {
        if (!current) return;
        setData(value => ({ projectId, items: value.projectId === projectId ? value.items : [], error: String(error) }));
        timer = setTimeout(() => void refresh(), 5000);
      }
    };
    void refresh();
    return () => { current = false; clearTimeout(timer); };
  }, [projectId, enabled, phase, snapshot, store]);
  return enabled && data.projectId === projectId ? { ...data, loading: false } : { items: [], error: null, loading: enabled };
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

export function ActiveWork({ items, state, store, ja }: { items: AssistantRequestItem[]; state: ApplicationState; store: ApplicationStore; ja: boolean }) {
  const work = items.filter(requestInFlight).map(item => ({ id: item.id, title: item.title,
    target: item.execution?.stepProgress?.steps.find(step => step.agentId && ['working', 'revising'].includes(step.status))?.agentId ?? item.execution?.registered?.agentId ?? 'p3-coordinator',
    status: item.execution?.state === 'reviewing' ? (ja ? '結果確認中' : 'Reviewing')
      : item.execution?.state === 'revising' ? (ja ? `修正中 · ${item.execution.attempt || 1}回目` : `Revising · ${item.execution.attempt || 1}`)
      : item.execution?.state === 'working' ? (ja ? '作業中' : 'Working')
      : item.execution?.state === 'unknown' || item.planning?.state === 'unknown' ? (ja ? '状況確認中' : 'Checking status')
      : (ja ? '準備中' : 'Preparing') }));
  // Legacy projects still have tasks; finished work must not leak into this list.
  if (!state.snapshot?.agents.some(agent => agent.id === 'p3-assistant')) for (const task of state.snapshot?.tasks ?? []) {
    if (['queued', 'assigned', 'running', 'in_progress', 'blocked', 'needs_review', 'needs_orchestrator_review'].includes(task.state))
      work.push({ id: task.id, title: task.title, target: task.ownerAgentId ?? state.selectedAgentId ?? '', status: task.state });
  }
  if (!work.length) return null;
  const row = (item: typeof work[number]) => <button key={item.id} type="button" title={item.title} onClick={() => store.selectAgent(item.target)}>
    <i aria-hidden="true" /><span>{item.title}</span><small>{item.status}</small></button>;
  return <aside className="active-work-stack" aria-label={ja ? '進行中の仕事' : 'Active work'}>
    {work.slice(0, 3).map(row)}
    {work.length > 3 && <details><summary>{ja ? `その他 ${work.length - 3} 件` : `${work.length - 3} more`}</summary><div>{work.slice(3).map(row)}</div></details>}
  </aside>;
}

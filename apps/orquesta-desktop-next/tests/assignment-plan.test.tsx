import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AssignmentPlan, requestInFlight } from '../src/features/workspace/AssignmentPlan';
import { ActiveWork, mergeOrchestrationMessages, workRows } from '../src/features/workspace/OrchestrationActivity';
import type { ApplicationState } from '../src/application/state';
import { AssistantControls } from '../src/features/workspace/AssistantControls';
import type { ApplicationStore } from '../src/application/store';
import type { AssistantRequestItem } from '../src/domain/models';
const item: AssistantRequestItem = { id: 'REQ-123', revision: 1, title: '空ファイル', scope: 'empty.txt を一つ作る', status: 'confirmed', decisions: '', openQuestions: '', targetFlow: '', sourceMessageId: 'm1', authorizationQuote: '任せる', updatedAt: '', executionState: 'not_dispatched',
  planning: { intentId: 'PLAN-123', requestRevision: 1, state: 'ready', coordinatorAgentId: 'p3-coordinator', threadId: 'thread', turnId: 'turn', error: null,
    proposal: { summary: '作成して空であることを確認する', acceptanceCriteria: ['サイズが0バイト'], openQuestions: [],
      specialists: [{ id: 'files', title: 'ファイル担当', specialty: 'ファイル作成と確認', existingAgentId: null, model: null, effort: null, contextRefs: [], requiredSkills: [], requiredTools: ['file write'] }],
      steps: [{ id: 'create', title: '作成とサイズ確認', description: 'empty.txt を作って読み返す', specialistId: 'files', dependsOn: [] }] } } };
const state = { snapshot: { agents: [
  { id: 'p3-assistant' }, { id: 'p3-coordinator', displayName: '統括者' },
] } } as ApplicationState;
beforeEach(() => { HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); }; HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); }; });
afterEach(cleanup);
test('active work shows at most three rows plus overflow, never a completed or withdrawn request', () => {
  const active = Array.from({ length: 5 }, (_, index) => ({ ...item, id: `req-${index}`, title: `仕事${index}`, executionMode: 'execute' as const }));
  const completed = { ...item, title: '完了済み', executionMode: 'execute' as const, execution: { id: 'done', state: 'completed' as const } };
  expect(requestInFlight(completed)).toBe(false);
  expect(requestInFlight({ ...active[0], status: 'withdrawn' })).toBe(false);
  render(<ActiveWork rows={workRows([...active, completed], state, true, true)} state={state} store={{ selectAgent: vi.fn() } as unknown as ApplicationStore} ja />);
  expect(screen.getByText('その他 2 件').closest('details')).not.toHaveAttribute('open');
  expect(document.querySelectorAll('.active-work-stack > button')).toHaveLength(3);
  expect(screen.queryByText('完了済み')).toBeNull();
});
test('handoffs are separate from human messages and historical completion has stable identity and chronology', () => {
  const history = [{ ...item, conversation: [{ id: 'handoff:plan', targetAgentId: 'p3-coordinator', senderAgentId: 'p3-assistant', senderLabel: 'Assistant',
    kind: 'handoff' as const, createdAt: '2026-09-06T01:00:00.000Z', title: item.title, text: item.scope, threadId: 'thread', turnId: 'turn' },
    { id: 'result:work', targetAgentId: 'p3-assistant', senderAgentId: 'p3-coordinator', senderLabel: 'Coordinator', kind: 'result' as const,
      createdAt: '2026-09-06T01:01:00.000Z', title: item.title, text: '保存済み', threadId: 'thread', turnId: 'review' }] }];
  const human = { id: 'human', role: 'user' as const, targetAgentId: 'p3-coordinator', authorLabel: 'You', text: '進捗を教えて', createdAt: '2026-09-06T01:00:30.000Z', evidenceLabel: null };
  const chat = mergeOrchestrationMessages([human], history, 'p3-coordinator');
  expect(chat[0]).toEqual(human);
  expect(chat[1].orchestration?.senderAgentId).toBe('p3-assistant');
  expect(chat[1].role).toBe('user');
  const first = mergeOrchestrationMessages([], history, 'p3-assistant');
  expect(first).toEqual(mergeOrchestrationMessages([], history, 'p3-assistant'));
  expect(first[0].id).toBe('result:work');
});

test('a correction stays active, while exhausted revisions leave the active stack and review JSON stays readable', () => {
  const revising = { ...item, executionMode: 'execute' as const, execution: { id: 'work', state: 'revising' as const, activity: 'running' as const, attempt: 1, maxRevisions: 2 } };
  expect(requestInFlight(revising)).toBe(true);
  expect(requestInFlight({ ...revising, execution: { ...revising.execution, state: 'needs_revision' } })).toBe(false);
  render(<ActiveWork rows={workRows([revising], state, true, true)} state={state} store={{ selectAgent: vi.fn() } as unknown as ApplicationStore} ja />);
  expect(screen.getByText('修正中 · 1回目')).toBeInTheDocument();
  const review = { accepted: false, summary: 'c.txt を追加してください', revisionInstructions: 'c.txt に three を保存する' };
  const requests = [{ ...revising, conversation: [{ id: 'handoff:work:review', targetAgentId: 'p3-coordinator', senderAgentId: 'p3-specialist-123456abcdef-1',
    senderLabel: 'Files', kind: 'handoff' as const, createdAt: '', title: item.title, text: 'a と b は保存済み', threadId: 'thread', turnId: 'review-turn', review }] }];
  const message = { id: 'response', role: 'agent' as const, targetAgentId: 'p3-coordinator', authorLabel: 'Coordinator', text: JSON.stringify(review),
    threadId: 'thread', turnId: 'review-turn', createdAt: '', evidenceLabel: null };
  expect(mergeOrchestrationMessages([message], requests, 'p3-coordinator')[0].text).toBe(review.summary);
});
test('shows an actual proposal and a minimal plan, without claiming execution or specialist registration', () => {
  render(<AssignmentPlan item={item} ja />);
  expect(screen.getByText('担当案ができました')).toBeInTheDocument();
  expect(screen.getByText('サイズが0バイト')).toBeInTheDocument();
  expect(screen.getByText('担当案を見る').closest('details')).not.toHaveAttribute('open');
  expect(screen.getByText('進め方')).toBeInTheDocument();
  expect(screen.getByText('新しい担当が必要')).toBeInTheDocument();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('button', { name: '実行' })).toBeNull();
});
test('older saved requests can be explicitly sent for planning, not retroactively auto-dispatched', async () => {
  const old = { ...item, planning: null };
  const start = vi.fn().mockResolvedValue([item]);
  render(<AssistantControls locale="ja" store={{ assistantRequests: vi.fn().mockResolvedValue([old]), startAssignmentPlanning: start } as unknown as ApplicationStore} />);
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '依頼と結果' }));
  fireEvent.click(await screen.findByRole('button', { name: '担当案を作る' }));
  await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(old));
  expect(await screen.findByText('担当案ができました')).toBeInTheDocument();
});
test('unknown delivery has no retry control, and stale proposals are visibly distinct', async () => {
  render(<AssistantControls locale="ja" store={{ assistantRequests: vi.fn().mockResolvedValue([{ ...item, planning: { ...item.planning, state: 'unknown', proposal: null } }]) } as unknown as ApplicationStore} />);
  fireEvent.click(screen.getByRole('button', { name: '依頼と結果' }));
  expect(await screen.findByText(/重複を避けて再送していません/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '担当案を再作成' })).toBeNull();
  cleanup(); render(<AssignmentPlan item={{ ...item, planning: { ...item.planning!, state: 'superseded' } }} ja={false} />);
  expect(screen.getByText('This proposal belongs to an older request revision')).toBeInTheDocument();
});

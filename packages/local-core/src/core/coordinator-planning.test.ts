import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { CoordinatorPlanning, CoordinatorContextStore } from './coordinator-planning';
import { assignmentProposalTool } from './assignment-proposal-tool';
import { AssistantConversation } from './assistant-conversation';
import { requestIntake } from './assistant-request-intake';
import { establishRuntimeBinding } from './runtime-binding-store';
import { MessageLedger } from './message-ledger-v2';
import { dispatchActionFingerprintForSend, type DesktopCodexService, type DesktopRuntimeSendInput } from './desktop-codex-service';
import type { AssignmentProposal } from '../contracts/p3-assistant';

const proposal = (): AssignmentProposal => ({ summary: 'ファイルを一つ作る案', acceptanceCriteria: ['empty.txt が空である'], openQuestions: [],
  specialists: [{ id: 'files', title: 'ファイル担当', specialty: 'ファイル作成', existingAgentId: null, model: 'fixture-model', effort: 'low', contextRefs: [], requiredSkills: [], requiredTools: ['file write'] }],
  steps: [{ id: 'create', title: '作成と確認', description: '空ファイルの作成後にサイズを確かめる', specialistId: 'files', dependsOn: [] }] });

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'orquesta-p3-planning-test-')), projectId = 'project-1';
  await establishRuntimeBinding({ rootPath: root, projectId, launchContext: { source: 'standalone', callingThreadId: null } });
  const assistant = new AssistantConversation(); await assistant.bindings.initializeFresh({ rootPath: root, projectId });
  const ledger = new MessageLedger(), statuses = new Map<string, string>();
  const runtime = { getRuntimeInfo: vi.fn(async () => ({ models: [{ id: 'fixture-model', supportedReasoningEfforts: [{ effort: 'low' }] }] })),
    interruptTurn: vi.fn(async ({ turnId }: { turnId: string }) => { statuses.set(turnId, 'interrupted'); }),
    readTurnStatus: vi.fn(async (_thread: string, turn: string) => statuses.get(turn) ?? 'inProgress'),
    sendMessage: vi.fn(async (input: DesktopRuntimeSendInput) => {
      const actionFingerprint = await dispatchActionFingerprintForSend(input);
      const delivery = { rootPath: root, projectId, messageId: input.messageId!, correlationId: input.correlationId,
        actionFingerprint, targetAgentId: 'p3-coordinator', threadId: null, turnId: null };
      await ledger.record({ ...delivery, state: 'queued' });
      const threadId = input.threadId ?? 'coordinator-thread';
      await ledger.record({ ...delivery, state: 'thread_ready', threadId });
      await input.onThreadReady!(threadId);
      await input.prepareConversation!(actionFingerprint);
      await ledger.record({ ...delivery, state: 'turn_starting', threadId });
      const turnId = `turn-${input.messageId}`;
      await ledger.record({ ...delivery, state: 'turn_started', threadId, turnId });
      return { threadId, turnId };
    }) };
  const controller = new CoordinatorPlanning(runtime as unknown as DesktopCodexService);
  const intake = await requestIntake(root, projectId);
  const update = { operationId: 'one', requestId: null, expectedRevision: 0, status: 'confirmed' as const, title: '空ファイル', scope: 'empty.txt 一つ', decisions: '', openQuestions: '', targetFlow: '', authorizationQuote: '任せる' };
  const source = { kind: 'agent' as const, messageId: 'm1', text: '任せる' };
  const item = intake.update(update, source);
  const start = { requestId: item.id, expectedRevision: 1, retryOf: null, requestedModel: null, effort: null };
  return { root, projectId, assistant, intake, controller, ledger, runtime, statuses, item, update, source, start };
}

test('old saved requests stay inert, automatic enqueue is idempotent, and coordinator receives only the packet', async () => {
  const f = await fixture();
  await f.controller.pump(f.root, f.projectId); expect(f.runtime.sendMessage).not.toHaveBeenCalled();
  const intent = await f.controller.enqueue(f.root, f.projectId, f.start);
  expect(await f.controller.enqueue(f.root, f.projectId, f.start)).toEqual(intent);
  await Promise.all([f.controller.pump(f.root, f.projectId), f.controller.pump(f.root, f.projectId)]);
  expect(f.runtime.sendMessage).toHaveBeenCalledOnce();
  const input = f.runtime.sendMessage.mock.calls[0][0];
  expect(input.text).toContain(f.item.scope); expect(input.text).not.toContain('CURRENT REQUESTS');
  expect(input).toMatchObject({ sandbox: 'read-only', nativeAgentPolicy: 'disabled', targetAgentId: 'p3-coordinator' });
  const sessions = await f.assistant.bindings.read(f.root, f.projectId);
  expect(sessions.status).toBe('ready');
  if (sessions.status === 'ready') expect(sessions.state.sessions[0]).toMatchObject({ agent_id: 'p3-coordinator', task_id: null, placement_intent_id: null, handoff_turn_id: null });
  expect((await f.controller.list(f.root, f.projectId))[0].planning?.state).toBe('planning');
  // A restarted controller uses the same durable ledger instead of sending twice.
  await new CoordinatorPlanning(f.runtime as unknown as DesktopCodexService).pump(f.root, f.projectId);
  expect(f.runtime.sendMessage).toHaveBeenCalledOnce();
});

test('an existing coordinator talking to the human finishes before a queued handoff is dispatched', async () => {
  const f = await fixture();
  await f.assistant.admit(f.root, f.projectId, 'coordinator-thread', 'p3-coordinator');
  const busy = vi.fn(async () => true);
  const controller = new CoordinatorPlanning({ ...f.runtime, isThreadBusy: busy } as unknown as DesktopCodexService);
  await controller.enqueue(f.root, f.projectId, f.start);
  await controller.pump(f.root, f.projectId);
  expect(f.runtime.sendMessage).not.toHaveBeenCalled();
  expect((await controller.list(f.root, f.projectId))[0].planning?.state).toBe('queued');
  busy.mockResolvedValue(false);
  await controller.pump(f.root, f.projectId);
  expect(f.runtime.sendMessage).toHaveBeenCalledOnce();
});

test('proposal persists, while the next request waits until the existing provider turn ends', async () => {
  const f = await fixture(); const intent = await f.controller.enqueue(f.root, f.projectId, f.start);
  const second = f.intake.update({ ...f.update, operationId: 'two', scope: 'second.txt 一つ' }, f.source);
  await f.controller.enqueue(f.root, f.projectId, { ...f.start, requestId: second.id });
  await f.controller.pump(f.root, f.projectId);
  f.intake.saveProposal(intent.id, proposal());
  await f.controller.pump(f.root, f.projectId); expect(f.runtime.sendMessage).toHaveBeenCalledOnce();
  f.statuses.set(`turn-${intent.id}`, 'completed');
  await f.controller.pump(f.root, f.projectId); expect(f.runtime.sendMessage).toHaveBeenCalledTimes(2);
  const view = (await f.controller.list(f.root, f.projectId)).find(item => item.id === f.item.id)!;
  expect(view.planning).toMatchObject({ state: 'ready', proposal: proposal() });
  expect(view.executionState).toBe('not_dispatched');
});

test('scoped tool rejects invented model settings, forbidden tools, expiration and stale requests', async () => {
  const f = await fixture(); const intent = await f.controller.enqueue(f.root, f.projectId, f.start);
  const prepared = await f.controller.prepare(f.root, f.projectId, intent, 'a'.repeat(64));
  const handler = prepared.bindTools({ threadId: 'thread', turnId: 'turn' } as never);
  const call = async (value: unknown, tool = assignmentProposalTool.name) => (await handler.handle({ tool, arguments: value } as never)).response;
  const bad = proposal(); bad.specialists[0].model = 'invented';
  expect(await call(bad)).toMatchObject({ success: false });
  expect(await call({}, 'spawn_agent')).toMatchObject({ success: false });
  expect(await call(proposal())).toMatchObject({ success: true });
  f.intake.update({ ...f.update, operationId: 'withdraw', requestId: f.item.id, expectedRevision: 1, status: 'withdrawn' }, f.source);
  expect(await call(proposal())).toMatchObject({ success: false });
  expect((await f.controller.list(f.root, f.projectId))[0].planning?.state).toBe('superseded');
  await handler.expire('done'); expect(await call(proposal())).toMatchObject({ success: false });
});

test('ambiguous delivery cannot retry or dispatch later jobs; known missing proposal can retry once', async () => {
  const f = await fixture(); const intent = await f.controller.enqueue(f.root, f.projectId, f.start);
  const record = { rootPath: f.root, projectId: f.projectId, messageId: intent.id, correlationId: intent.id, targetAgentId: 'p3-coordinator', actionFingerprint: 'a'.repeat(64), threadId: null, turnId: null };
  await f.ledger.record({ ...record, state: 'queued' });
  await f.ledger.record({ ...record, state: 'thread_ready', threadId: 'unknown-thread' });
  await f.ledger.record({ ...record, state: 'turn_starting', threadId: 'unknown-thread' });
  await f.controller.pump(f.root, f.projectId); expect(f.runtime.sendMessage).not.toHaveBeenCalled();
  expect((await f.controller.list(f.root, f.projectId))[0].planning?.state).toBe('unknown');
  await expect(f.controller.enqueue(f.root, f.projectId, { ...f.start, retryOf: intent.id })).rejects.toThrow('not_safe');
  await f.ledger.record({ ...record, state: 'completed', threadId: 'unknown-thread', turnId: 'done-without-proposal' });
  const next = await f.controller.enqueue(f.root, f.projectId, { ...f.start, retryOf: intent.id });
  expect(next.attempt).toBe(1);
  expect(await f.controller.enqueue(f.root, f.projectId, { ...f.start, retryOf: intent.id })).toEqual(next);
});

test('coordinator instructions are separate, highest user-editable, and do not copy assistant memory', async () => {
  const f = await fixture();
  const assistant = await f.assistant.contexts.initialize(f.root, f.projectId);
  await f.assistant.contexts.save(f.root, f.projectId, 'PRIVATE_ASSISTANT_GUIDANCE', assistant.savedRevision);
  const store = new CoordinatorContextStore(), context = await store.initialize(f.root, f.projectId);
  await store.save(f.root, f.projectId, 'COORDINATOR_GUIDANCE', context.savedRevision);
  const pack = await store.prepareTurn(f.root, f.projectId, 'm1', 'a'.repeat(64));
  expect(pack.text).not.toContain('PRIVATE_ASSISTANT_GUIDANCE');
  expect(pack.text.indexOf('COORDINATOR_GUIDANCE')).toBeLessThan(pack.text.indexOf('ROLE.md'));
  await Promise.all([f.assistant.admit(f.root, f.projectId, 'assistant-thread'), new AssistantConversation().admit(f.root, f.projectId, 'coordinator-thread', 'p3-coordinator')]);
  const bindings = await f.assistant.bindings.read(f.root, f.projectId);
  if (bindings.status === 'ready') expect(bindings.state.sessions).toHaveLength(2); else throw new Error('bindings_not_ready');
});

test('withdrawal interrupts the exact active planning turn and never dispatches withdrawn work', async () => {
  const f = await fixture(); const intent = await f.controller.enqueue(f.root, f.projectId, f.start);
  await f.controller.pump(f.root, f.projectId);
  f.intake.update({ ...f.update, operationId: 'withdraw', requestId: f.item.id, expectedRevision: 1, status: 'withdrawn' }, f.source);
  await f.controller.pump(f.root, f.projectId);
  expect(f.runtime.interruptTurn).toHaveBeenCalledExactlyOnceWith({ correlationId: `cancel-${intent.id}`, threadId: 'coordinator-thread', turnId: `turn-${intent.id}` });
  await f.controller.pump(f.root, f.projectId); expect(f.runtime.sendMessage).toHaveBeenCalledOnce();
  expect((await f.controller.list(f.root, f.projectId))[0].planning?.state).toBe('superseded');
});

test('failure before dispatch is durable and does not starve a later queued request', async () => {
  const f = await fixture();
  const first = await f.controller.enqueue(f.root, f.projectId, f.start);
  const second = f.intake.update({ ...f.update, operationId: 'two' }, f.source);
  await f.controller.enqueue(f.root, f.projectId, { ...f.start, requestId: second.id });
  f.runtime.sendMessage.mockRejectedValueOnce(new Error('pre-dispatch fixture failure'));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try { await f.controller.pump(f.root, f.projectId); } finally { log.mockRestore(); }
  expect(f.runtime.sendMessage).toHaveBeenCalledTimes(2);
  expect((await f.ledger.read({ rootPath: f.root, messageId: first.id }))?.state).toBe('failed');
});

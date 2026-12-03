import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import executionKernel from '@orquesta/execution-kernel';
import { readProjectActivities } from '@orquesta/project-structure/src/activity-ledger.js';
import { expect, test, vi } from 'vitest';
import { CoordinatorPlanning, CoordinatorContextStore } from './coordinator-planning';
import { assignmentProposalTool } from './assignment-proposal-tool';
import { AssistantConversation } from './assistant-conversation';
import { requestIntake } from './assistant-request-intake';
import { establishRuntimeBinding } from './runtime-binding-store';
import { MessageLedger } from './message-ledger-v2';
import { dispatchActionFingerprintForSend, type DesktopCodexService, type DesktopRuntimeSendInput } from './desktop-codex-service';
import { adjustmentsForExecution, decisionDeliveryId, decisionDeliveryReceipts, decisionReviewId } from './decision-delivery-data';
import { prepareDirectAgentConversation } from './direct-agent-conversation';
import { directDecisionRecordTool } from './direct-project-decisions';
import { specialistContexts } from './luca-specialist-provisioner';
import { PlacementTaskPort } from './placement-task-port';
import { projectSnapshotFromDocuments } from './repository-reader';
import type { AssignmentProposal } from '../contracts/p3-assistant';

const proposal = (): AssignmentProposal => ({ summary: 'ファイルを一つ作る案', acceptanceCriteria: ['empty.txt が空である'], openQuestions: [],
  specialists: [{ id: 'files', title: 'ファイル担当', specialty: 'ファイル作成', existingAgentId: null, model: 'fixture-model', effort: 'low', contextRefs: [], requiredSkills: [], requiredTools: ['file write'] }],
  steps: [{ id: 'create', title: '作成と確認', description: '空ファイルの作成後にサイズを確かめる', specialistId: 'files', dependsOn: [] }] });

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'orquesta-p3-planning-test-')), projectId = 'project-1';
  await establishRuntimeBinding({ rootPath: root, projectId, launchContext: { source: 'standalone', callingThreadId: null } });
  const assistant = new AssistantConversation(); await assistant.bindings.initializeFresh({ rootPath: root, projectId });
  const ledger = new MessageLedger(), statuses = new Map<string, string>(), lostReceipts = new Set<string>();
  const runtime = { getRuntimeInfo: vi.fn(async () => ({ models: [{ id: 'fixture-model', supportedReasoningEfforts: [{ effort: 'low' }] }] })),
    interruptTurn: vi.fn(async ({ turnId }: { turnId: string }) => { statuses.set(turnId, 'interrupted'); }),
    readTurnStatus: vi.fn(async (_thread: string, turn: string) => statuses.get(turn) ?? 'inProgress'),
    sendMessage: vi.fn(async (input: DesktopRuntimeSendInput) => {
      const actionFingerprint = await dispatchActionFingerprintForSend(input);
      const delivery = { rootPath: root, projectId, messageId: input.messageId!, correlationId: input.correlationId,
        actionFingerprint, targetAgentId: input.targetAgentId, threadId: null, turnId: null };
      await ledger.record({ ...delivery, state: 'queued' });
      const threadId = input.threadId ?? 'coordinator-thread';
      await ledger.record({ ...delivery, state: 'thread_ready', threadId });
      await input.onThreadReady?.(threadId);
      await input.prepareConversation!(actionFingerprint);
      await ledger.record({ ...delivery, state: 'turn_starting', threadId });
      if (lostReceipts.has(input.messageId!)) throw new Error('The provider accepted the turn but the receipt was lost.');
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
  return { root, projectId, assistant, intake, controller, ledger, runtime, statuses, lostReceipts, item, update, source, start };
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

test('delivers a specialist decision with its human evidence and preserves the receipt across restarts', async () => {
  const f = await fixture();
  try {
    const specialist = 'p3-specialist-123456789abc-1';
    await specialistContexts(specialist).prepareProject(f.root, f.projectId);
    const request = f.intake.update({ ...f.update, operationId: 'background', title: '背景制作', scope: '背景の制作',
      executionMode: 'execute' }, f.source);
    const intent = f.intake.requestPlanning({ requestId: request.id, expectedRevision: request.revision });
    const plan = proposal();
    plan.steps[0].title = '背景制作';
    f.intake.saveProposal(intent.id, plan);
    const execution = f.intake.admitExecution(intent.id);
    const fact = { rootPath: f.root, projectId: f.projectId, messageId: intent.id, correlationId: intent.id,
      actionFingerprint: 'a'.repeat(64), targetAgentId: 'p3-coordinator', threadId: null, turnId: null };
    await f.ledger.record({ ...fact, state: 'queued' });
    await f.ledger.record({ ...fact, threadId: 'coordinator-thread', state: 'thread_ready' });
    await f.ledger.record({ ...fact, threadId: 'coordinator-thread', state: 'turn_starting' });
    await f.ledger.record({ ...fact, threadId: 'coordinator-thread', turnId: 'plan-turn', state: 'completed' });
    const taskId = `work:${execution.id}`;
    const tasks = new PlacementTaskPort(f.root);
    await tasks.initializeFresh({ projectId: f.projectId });
    const task = { task_id: taskId, task_kind: 'specialist_work' as const, placement_intent_id: 'PI-123456789abc',
      assigned_agent_id: specialist, owner_agent_id: specialist, role_id: 'p3-specialist', role_version: 1,
      purpose: request.scope, acceptance_criteria: plan.acceptanceCriteria, state: 'queued' as const,
      dependencies: [], blocked_by: [], result_summary: null, accepted_at: null, specialist_report_required: true as const,
      created_at: execution.createdAt, updated_at: execution.createdAt };
    await tasks.reconcilePlacementTasks({ projectId: f.projectId, placementIntentId: task.placement_intent_id,
      tasks: [{ ...task, placement_fingerprint: executionKernel.taskFingerprint(task) }] });
    f.intake.recordExecutionFact(execution.id, 'registered', { agentId: specialist, taskId, threadId: 'visual-thread',
      registrationMessageId: null, title: '背景担当', model: 'fixture-model', effort: 'low', skills: [], tools: [] });
    const complete = async (messageId: string, targetAgentId: string, threadId: string, turnId: string) => {
      const record = { ...fact, messageId, correlationId: messageId, targetAgentId };
      await f.ledger.record({ ...record, state: 'queued' });
      await f.ledger.record({ ...record, threadId, state: 'thread_ready' });
      await f.ledger.record({ ...record, threadId, state: 'turn_starting' });
      await f.ledger.record({ ...record, threadId, turnId, state: 'completed' });
    };
    await complete(execution.id, specialist, 'visual-thread', 'background-work');
    f.intake.recordExecutionFact(execution.id, 'result', { summary: '背景の初稿', outcome: 'reported',
      source: { threadId: 'visual-thread', turnId: 'background-work', itemId: 'initial-result' }, artifacts: [], checks: [] });
    await complete(`${execution.id}-review`, 'p3-coordinator', 'coordinator-thread', 'old-review');

    const queued = vi.fn();
    const chat = async (text: string, messageId: string) => {
      const conversation = await prepareDirectAgentConversation({ rootPath: f.root, projectId: f.projectId,
        targetAgentId: specialist, text, messageId }, 'b'.repeat(64), [], f.assistant.humanMessages, queued);
      const tools = conversation.bindTools({ threadId: 'visual-thread', turnId: `turn-${messageId}` } as never);
      const result = await tools.handle({ tool: directDecisionRecordTool.name, arguments: {
        summary: '3D案を採用', evidence: [{ label: '試作', url: 'assets/3d-preview.png' }],
      } } as never);
      expect(result.response.success).toBe(true);
      await tools.expire('test');
      return JSON.parse(result.response.contentItems[0].text);
    };
    await chat('3D案を採用。記録だけにしてください。', 'record-only');
    await f.controller.pump(f.root, f.projectId);
    expect(f.runtime.sendMessage).not.toHaveBeenCalled();
    expect(queued).not.toHaveBeenCalled();

    const quote = '3D案を採用、今進んでいる背景制作にも伝えて';
    const decision = await chat(quote, 'human-share');
    expect(queued).toHaveBeenCalledOnce();
    const messageId = decisionDeliveryId(decision.id);
    const { agentRegistry, organization, formations } = executionKernel.createFoundationOrganizationV3Bundle({ createdAt: execution.createdAt });
    const decisionCards = () => projectSnapshotFromDocuments({ rootPath: f.root, projectId: f.projectId,
      documents: { agents: agentRegistry, organization, formations, tasks: { tasks: [] }, projectActivities: readProjectActivities(f.root) }
    }).projectMap!.activities;
    expect(decisionCards().find(entry => entry.id === decision.id)).toMatchObject({
      source: 'human-share', coordinatorDelivery: { status: 'pending', quote, summary: null },
    });
    const turnId = `turn-${messageId}`;
    f.lostReceipts.add(messageId);
    const busy = vi.fn(async () => true);
    const listConversation = vi.fn(async () => ({ nextCursor: null, items: [{
      role: 'agent', targetAgentId: 'p3-coordinator', turnId,
      text: JSON.stringify({ summary: '背景制作に反映します', adjustments: [
        { executionId: execution.id, instructions: '既存の背景制作を3D案に合わせる。' },
        { executionId: 'unrelated-execution', instructions: '開始する。' },
      ] }),
    }] }));
    const reconcileDispatch = vi.fn(async (_input: Parameters<DesktopCodexService['reconcileDispatch']>[0]) => {
      throw new Error('The provider does not yet have readable turn history.');
    });
    const restart = (advanceWork = false) => new CoordinatorPlanning(
      { ...f.runtime, isThreadBusy: busy, listConversation, reconcileDispatch } as unknown as DesktopCodexService,
      undefined, undefined, advanceWork ? () => f.root : undefined);
    await f.assistant.admit(f.root, f.projectId, 'coordinator-thread', 'p3-coordinator');
    await restart().pump(f.root, f.projectId);
    expect(f.runtime.sendMessage).not.toHaveBeenCalled();
    busy.mockResolvedValue(false);
    await restart().pump(f.root, f.projectId);
    expect(f.runtime.sendMessage).toHaveBeenCalledOnce();
    const input = f.runtime.sendMessage.mock.calls[0][0];
    expect(input).toMatchObject({ messageId, targetAgentId: 'p3-coordinator', sandbox: 'read-only' });
    expect(input.text).toContain(quote);
    expect(input.text).toContain('assets/3d-preview.png');
    expect(input.text).toContain('visual-thread');
    expect(await restart().pump(f.root, f.projectId)).toBe(true);
    expect(f.runtime.sendMessage).toHaveBeenCalledOnce();
    expect(decisionDeliveryReceipts(f.root, f.projectId)).toEqual([]);

    reconcileDispatch.mockImplementation(async recovery => {
      await f.ledger.record({ ...fact, messageId, correlationId: messageId, actionFingerprint: recovery.actionFingerprint,
        threadId: 'coordinator-thread', turnId, state: 'turn_started' });
      throw new Error('The durable receipt is recovered even if the runtime reply is lost again.');
    });
    f.statuses.set(turnId, 'completed');
    await restart().pump(f.root, f.projectId);
    await restart().pump(f.root, f.projectId);
    const receipts = decisionDeliveryReceipts(f.root, f.projectId);
    expect(receipts).toMatchObject([{ status: 'received', decision_id: decision.id, source: { turn_ref: turnId },
      adjustments: [{ executionId: execution.id, instructions: '既存の背景制作を3D案に合わせる。' }] }]);
    expect(decisionCards().find(entry => entry.id === decision.id)?.coordinatorDelivery).toEqual({
      status: 'received', quote, summary: '背景制作に反映します',
    });
    expect(decisionCards().some(entry => entry.id === messageId)).toBe(false);
    expect(adjustmentsForExecution(receipts, execution.id)).toEqual([{ decisionId: decision.id, instructions: '既存の背景制作を3D案に合わせる。' }]);
    expect(f.runtime.sendMessage).toHaveBeenCalledOnce();

    // The old review was completed by the provider before the decision but
    // never applied by the host. Only a review of the adjusted work may settle it.
    const reviewId = decisionReviewId(execution.id, adjustmentsForExecution(receipts, execution.id));
    await restart(true).pump(f.root, f.projectId);
    expect(f.runtime.sendMessage).toHaveBeenCalledTimes(2);
    const reviewInput = f.runtime.sendMessage.mock.calls[1][0];
    expect(reviewInput).toMatchObject({ messageId: reviewId, targetAgentId: 'p3-coordinator' });
    const reviewPacket = await reviewInput.prepareConversation!(await dispatchActionFingerprintForSend(reviewInput));
    expect(reviewPacket.instructions).toContain('既存の背景制作を3D案に合わせる。');
    expect(f.intake.executions().facts[execution.id].review).toBeUndefined();
    await restart(true).pump(f.root, f.projectId);
    expect(f.runtime.sendMessage).toHaveBeenCalledTimes(2);
    listConversation.mockResolvedValueOnce({ nextCursor: null, items: [{
      role: 'agent', targetAgentId: 'p3-coordinator', turnId: `turn-${reviewId}`,
      text: JSON.stringify({ accepted: true, summary: '3D案の反映を確認', revisionInstructions: null }),
    }] });
    f.statuses.set(`turn-${reviewId}`, 'completed');
    await restart(true).pump(f.root, f.projectId);
    await restart(true).pump(f.root, f.projectId);
    expect(f.runtime.sendMessage).toHaveBeenCalledTimes(2);
    expect(f.intake.executions().facts[execution.id].review).toMatchObject({ accepted: true, summary: '3D案の反映を確認' });
    expect(tasks.read(f.projectId)).toMatchObject({ status: 'ready', state: { tasks: [{ task_id: taskId, state: 'accepted' }] } });
    expect(f.intake.executions().intents.map(item => item.id)).toEqual([execution.id]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

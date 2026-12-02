import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { DesktopCodexService, dispatchActionFingerprintForSend, type CanonicalCodexAdapter } from './desktop-codex-service';
import { MessageLedger } from './message-ledger-v2';
import { establishRuntimeBinding } from './runtime-binding-store';
import { SessionBindingResolver } from './session-binding-resolver';
import { SessionBindingStore } from './session-binding-store';

type Turn = { id: string; status: string; items: Array<Record<string, unknown>> };

test('drains the fifteenth compaction, recovers a lost handoff receipt, and keeps both sends in one new generation', async () => {
  const rootPath = await realpath(await mkdtemp(path.join(os.tmpdir(), 'orquesta-continuity-')));
  const scope = { rootPath, projectId: 'continuity-project' };
  const targetAgentId = 'orquesta-admin';
  const store = new SessionBindingStore({ verifyRuntimeAuthority: async () => {} });
  const ledger = new MessageLedger();
  const roles = new SessionBindingResolver();
  const turns = new Map<string, Turn[]>([
    ['predecessor', [{ id: 'long-turn', status: 'completed', items: [
      ...Array.from({ length: 14 }, (_, i) => ({ type: 'contextCompaction', id: `compact-${i}` })),
      { type: 'contextCompaction', id: 'compact-13' },
      { type: 'agentMessage', id: 'original-answer', text: 'Earlier answer' }
    ] }]]
  ]);
  const starts: { threadId: string; prompt: string }[] = [];
  let successorCount = 0;
  let loseHandoffReply = true;
  let busy = false;
  let busyObserved = false;
  let listener: ((event: Record<string, unknown>) => void) | undefined;
  const profile = { cwd: rootPath, runtime_workspace_roots: [rootPath], instruction_sources: [] };
  const adapter = {
    subscribeEvents: async ({ listener: receive }) => { listener = receive; return { ok: true }; },
    runtimeInfo: async () => ({ ok: true, provider_connection_id: 'fixture-provider' }),
    readThread: async ({ threadId }) => {
      const active = busy && threadId === 'predecessor';
      busyObserved ||= active;
      return { ok: true, thread: { id: threadId, cwd: rootPath,
        status: { type: active ? 'active' : 'idle' }, turns: turns.get(String(threadId)) } };
    },
    listThreadTurns: async ({ threadId, limit }) => ({
      ok: true, turns: turns.get(String(threadId))?.slice(0, Number(limit)), next_cursor: null
    }),
    setThreadName: async () => ({ ok: true }),
    createThread: async () => {
      const threadId = `successor-${++successorCount}`;
      turns.set(threadId, []);
      return { ok: true, thread_id: threadId, runtime_profile: profile };
    },
    resumeThread: async ({ threadId }) => ({ ok: true, thread_id: threadId, runtime_profile: profile }),
    startTurn: async ({ threadId: value, input, correlationId }) => {
      const threadId = String(value);
      const prompt = (input as { text: string }[])[0].text;
      const id = `turn-${starts.length + 1}`;
      starts.push({ threadId, prompt });
      const checkpoint = prompt.includes('phase="checkpoint"');
      const handoff = prompt.includes('phase="handoff"');
      expect(busy && threadId === 'predecessor').toBe(false);
      turns.get(threadId)!.unshift({ id, status: 'completed', items: [
        { id: id + '-user', type: 'userMessage', content: [{ type: 'text', text: prompt }] },
        { id: id + '-agent', type: 'agentMessage', phase: 'final_answer',
          text: checkpoint ? 'Keep the standing instruction and finish the existing work.' : handoff ? '引き継ぎを確認しました。' : prompt }
      ] });
      listener?.({ type: 'turn_completed', correlation_id: correlationId, thread_id: threadId, turn_id: id, status: 'completed' });
      if (handoff && loseHandoffReply) {
        loseHandoffReply = false;
        return { ok: false, error: { message: 'connection closed after the handoff completed' } };
      }
      return { ok: true, thread_id: threadId, turn_id: id };
    },
    shutdown: async () => ({ ok: true })
  } satisfies Partial<CanonicalCodexAdapter>;
  const createService = () => {
    const service = new DesktopCodexService({ adapter: adapter as CanonicalCodexAdapter, messageLedger: ledger });
    service.enableSessionContinuity();
    return service;
  };
  let service = createService();
  const send = (id: string) => service.sendMessage({ ...scope, targetAgentId, correlationId: id, messageId: id,
    threadId: 'predecessor', text: id, attachments: [], requestedModel: null, recommendedModel: null });
  try {
    const authority = await establishRuntimeBinding({ ...scope, launchContext: { source: 'standalone', callingThreadId: null } });
    await store.initializeFresh(scope);
    await store.upsertAcceptedFoundationBinding({ ...scope, expectedRevision: 0, agentId: targetAgentId,
      sessionId: 'luca-original', threadId: 'predecessor', handoffTurnId: 'initial', acceptedAt: new Date().toISOString(),
      runtimeAuthorityId: authority.runtime_authority_id, visibility: 'desktop_only' });

    const first = await send('before-threshold');
    expect(first.threadId).toBe('predecessor');
    expect(successorCount).toBe(0);

    busy = true;
    turns.get('predecessor')!.unshift({ id: 'last-in-flight', status: 'inProgress',
      items: [{ type: 'contextCompaction', id: 'compact-14' }] });
    const pending = send('interrupted-admission');
    const stopped = expect(pending).rejects.toMatchObject({ outcomeUnknown: true });
    await vi.waitFor(() => expect(busyObserved).toBe(true));
    expect(starts).toHaveLength(1);
    const fingerprint = await dispatchActionFingerprintForSend({ ...scope, targetAgentId, correlationId: 'interrupted-admission',
      threadId: 'predecessor', text: 'interrupted-admission', attachments: [], requestedModel: null, recommendedModel: null });
    await expect(service.reconcileDispatch({ ...scope, messageId: 'interrupted-admission', actionFingerprint: fingerprint }))
      .rejects.toMatchObject({ outcomeUnknown: true });
    await service.shutdown();
    await stopped;
    expect(await ledger.read({ rootPath, messageId: 'interrupted-admission' })).toBeNull();
    service = createService();
    busyObserved = false;
    const rejected = expect(send('interrupted-admission')).rejects.toMatchObject({ outcomeUnknown: true });
    await vi.waitFor(() => expect(busyObserved).toBe(true));
    turns.get('predecessor')![0].status = 'completed';
    busy = false;
    await rejected;
    expect(await ledger.read({ rootPath, messageId: 'interrupted-admission' })).toBeNull();

    await service.shutdown();
    service = createService();
    expect((await roles.resolveDispatchSession(rootPath, scope.projectId, targetAgentId)).threadId).toBe('predecessor');
    await expect(service.reconcileDispatch({ ...scope, messageId: 'interrupted-admission', actionFingerprint: fingerprint }))
      .rejects.toMatchObject({ details: { deliveryNotStarted: true } });
    const [a, b] = await Promise.all([send('interrupted-admission'), send('user-two')]);
    expect([a.threadId, b.threadId]).toEqual(['successor-1', 'successor-1']);
    expect(a.turnId).not.toBe(b.turnId);
    expect(starts.filter(call => call.prompt.includes('phase="checkpoint"'))).toHaveLength(1);
    const handoffs = starts.filter(call => call.prompt.includes('phase="handoff"'));
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0].prompt).toContain('Keep the standing instruction and finish the existing work.');
    expect(await roles.resolveDispatchSession(rootPath, scope.projectId, targetAgentId, 'predecessor')).toEqual({
      threadId: 'successor-1', attachmentToolState: 'supported'
    });
    const generations = await roles.resolveConversationSessions(rootPath, scope.projectId, targetAgentId);
    expect(generations.map(generation => generation.ownershipStatus)).toEqual(['superseded', 'owner']);
    const history = await service.listLogicalConversation({ ...scope, correlationId: 'history', targetAgentId, limit: 30, generations });
    expect(history.nextCursor).toBeTruthy();
    const earlier = await service.listLogicalConversation({ correlationId: 'older-history', cursor: history.nextCursor,
      targetAgentId, limit: 30, generations });
    expect(earlier.items).toContainEqual(expect.objectContaining({ text: 'Earlier answer' }));
    expect(earlier.items).toContainEqual(expect.objectContaining({ kind: 'session_boundary' }));
    expect(history.items).not.toContainEqual(expect.objectContaining({ text: '引き継ぎを確認しました。' }));

    await service.shutdown();
    service = createService();
    expect((await send('interrupted-admission')).turnId).toBe(a.turnId);
    expect(starts).toHaveLength(5);
    // The provider may have persisted the client ID before Core recorded
    // acceptance. A different user's item on the same thread proves nothing.
    const ambiguous = {
      ...scope, targetAgentId, messageId: 'lost-provider-response', correlationId: 'prior-runtime',
      threadId: 'successor-1', text: 'Run once.', attachments: [], requestedModel: null, recommendedModel: null
    };
    const actionFingerprint = await dispatchActionFingerprintForSend(ambiguous);
    const facts = { ...ambiguous, actionFingerprint, turnId: null };
    await ledger.record({ ...facts, state: 'queued', threadId: null });
    await ledger.record({ ...facts, state: 'thread_ready' });
    await ledger.record({ ...facts, state: 'turn_starting' });
    await expect(service.reconcileDispatch({ ...scope, messageId: ambiguous.messageId, actionFingerprint }))
      .rejects.toMatchObject({ outcomeUnknown: true });
    turns.get('successor-1')!.unshift({ id: 'provider-turn-before-crash', status: 'completed', items: [
      { id: 'matching-user', type: 'userMessage', clientId: ambiguous.messageId, content: [{ type: 'text', text: ambiguous.text }] }
    ] });
    expect(await service.sendMessage(ambiguous)).toMatchObject({ turnId: 'provider-turn-before-crash' });
    expect(starts).toHaveLength(5);
  } finally {
    await service.shutdown();
    await rm(rootPath, { recursive: true, force: true });
  }
}, 10_000);

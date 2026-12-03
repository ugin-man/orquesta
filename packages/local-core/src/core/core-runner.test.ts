import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  activateProjectMessageDeliveryStorage,
  establishSelectedProjectRuntimeBinding,
  inspectSelectedProjectBootstrap,
  prepareSelectedProjectBootstrap,
  resolveDesktopOperationRoot,
  runDesktopCore,
  type DesktopCoreTransport
} from './core-runner';
import { dispatchActionFingerprintForSend, type DesktopRuntimeSendInput, type DesktopCodexService } from './desktop-codex-service';
import { establishRuntimeBinding, readRuntimeBinding, readRuntimeBindingEvidence } from './runtime-binding-store';
import { MessageLedger, migrateLegacyMessageLedger } from './message-ledger-v2';
import { ProjectBootstrapPlacementService } from './project-bootstrap-placement-service';
import { ProjectWriterLease } from './project-writer-lease';
import { InspectionRunController } from './inspection-run-controller';
import { WorkflowRunController } from './workflow-run-controller';
import type { RuntimeApprovalRequest, RuntimeNotification } from './protocol';
import type { AssistantRequestItem, OrchestrationConversationItem } from '../contracts/p3-assistant';
import { SessionBindingStore } from './session-binding-store';
import { RepositoryRuntime } from './repository-runtime';

const roots: string[] = [];
const PRODUCT_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function runtimeProject(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orquesta-core-runner-'));
  roots.push(root);
  await mkdir(path.join(root, '.orquesta', 'state'), { recursive: true });
  return root;
}

describe('selected project runtime binding', () => {
  test('establishes Codex-hosted ownership only after the calling task is visible', async () => {
    const root = await runtimeProject();
    const establish = vi.fn(async () => ({ mode: 'codex_hosted' as const }));
    const launchContext = { source: 'argv' as const, callingThreadId: 'thread-calling-chat' };

    await establishSelectedProjectRuntimeBinding(
      { rootPath: root, projectId: 'repo-1', launchContext },
      async () => [{ id: 'thread-calling-chat', archived: false }],
      establish as never
    );

    expect(establish).toHaveBeenCalledWith({
      rootPath: root, projectId: 'repo-1', launchContext, allowLegacyProjectIdAdoption: false
    });
  });

  test('fails closed before writing when the calling task is absent', async () => {
    const root = await runtimeProject();
    const establish = vi.fn();
    await expect(establishSelectedProjectRuntimeBinding(
      {
        rootPath: root,
        projectId: 'repo-1',
        launchContext: { source: 'argv', callingThreadId: 'thread-calling-chat' }
      },
      async () => [],
      establish
    )).rejects.toThrow('codex_hosted_calling_thread_not_in_project:thread-calling-chat');
    expect(establish).not.toHaveBeenCalled();
  });

  test('keeps an exact existing runtime authority byte-stable', async () => {
    const root = await runtimeProject();
    await establishRuntimeBinding({
      rootPath: root,
      projectId: 'repo-1',
      launchContext: { source: 'standalone', callingThreadId: null },
      authorityId: () => 'runtime-authority-1',
      now: () => new Date('2026-08-25T00:00:00.000Z')
    });
    const before = await readFile(path.join(root, '.orquesta', 'state', 'runtime-binding.json'));
    const establish = vi.fn();

    await establishSelectedProjectRuntimeBinding(
      { rootPath: root, projectId: 'repo-1' },
      async () => [],
      establish
    );

    expect(establish).not.toHaveBeenCalled();
    await expect(readRuntimeBinding(root)).resolves.toMatchObject({ runtime_authority_id: 'runtime-authority-1' });
    expect(await readFile(path.join(root, '.orquesta', 'state', 'runtime-binding.json'))).toEqual(before);
  });
});

describe('rootless project bootstrap cutover', () => {
  test('resolves Desktop operation assets only from the packaged runtime authority', async () => {
    const runtimeDist = await mkdtemp(path.join(os.tmpdir(), 'orquesta-runtime-assets-'));
    roots.push(runtimeDist);
    const references = path.join(runtimeDist, 'orquesta', 'references');
    await mkdir(references, { recursive: true });
    await writeFile(path.join(references, 'desktop-operation-catalog.generated.json'), '{}\n', 'utf8');

    expect(resolveDesktopOperationRoot({ ORQUESTA_NEXT_RUNTIME_DIST: runtimeDist })).toBe(runtimeDist);
    expect(() => resolveDesktopOperationRoot({})).toThrow('desktop_operation_root_unavailable');
    expect(() => resolveDesktopOperationRoot({ ORQUESTA_NEXT_RUNTIME_DIST: 'relative-runtime' }))
      .toThrow('desktop_operation_root_unavailable');
  });

  test('returns legacy v2 read-only before reconciling a conflicting runtime launch mode', async () => {
    const root = await runtimeProject();
    const organizationPath = path.join(root, '.orquesta', 'state', 'organization.json');
    const rolesPath = path.join(root, '.orquesta', 'state', 'roles.json');
    await writeFile(organizationPath, '{"schema_version":2,"revision":1}\n', 'utf8');
    await writeFile(rolesPath, '{"schema_version":1,"roles":[]}\n', 'utf8');
    await establishRuntimeBinding({
      rootPath: root,
      projectId: 'project-1',
      launchContext: { source: 'standalone', callingThreadId: null },
      authorityId: () => 'runtime-authority-legacy',
      now: () => new Date('2026-08-25T00:00:00.000Z')
    });
    const bindingPath = path.join(root, '.orquesta', 'state', 'runtime-binding.json');
    const before = await Promise.all([readFile(organizationPath), readFile(rolesPath), readFile(bindingPath)]);
    const listThreads = vi.fn(async () => [{ id: 'thread-calling-chat', archived: false }]);

    const result = await prepareSelectedProjectBootstrap({
      rootPath: root,
      projectId: 'project-1',
      launchContext: { source: 'argv', callingThreadId: 'thread-calling-chat' }
    }, listThreads);

    expect(result.classification).toMatchObject({
      status: 'legacy_v2', reason: 'organization_v2_migration_required', no_write: true
    });
    expect(listThreads).not.toHaveBeenCalled();
    expect(await Promise.all([readFile(organizationPath), readFile(rolesPath), readFile(bindingPath)])).toEqual(before);
  });

  test('resumes from a binding-only crash and reaches ready with the same validated receipt', async () => {
    const root = await runtimeProject();
    const selection = { rootPath: root, projectId: 'project-1' };

    const bindingOnly = await prepareSelectedProjectBootstrap(selection, async () => []);
    expect(bindingOnly.classification).toMatchObject({ status: 'fresh' });
    expect(bindingOnly.runtimeEvidence?.sha256).toMatch(/^[a-f0-9]{64}$/u);
    const bindingBytes = await readFile(path.join(root, '.orquesta', 'state', 'runtime-binding.json'));

    // A new Core process has no in-memory bootstrap service. It must recover from canonical evidence alone.
    const afterRestart = await prepareSelectedProjectBootstrap(selection, async () => []);
    expect(afterRestart.classification).toMatchObject({ status: 'fresh' });
    expect(afterRestart.runtimeEvidence?.sha256).toBe(bindingOnly.runtimeEvidence?.sha256);
    expect(await readFile(path.join(root, '.orquesta', 'state', 'runtime-binding.json'))).toEqual(bindingBytes);

    const sendMessage = vi.fn(async (input: { targetAgentId: string }) => ({
      threadId: `thread-${input.targetAgentId}`,
      turnId: `turn-${input.targetAgentId}`,
      modelEvidence: {
        recommendedModel: null,
        requestedModel: null,
        appliedModel: null,
        actualModel: null,
        actualModelEvidence: 'unknown' as const
      }
    }));
    const readTurnStatus = vi.fn(async () => 'completed');
    const listConversation = vi.fn(async (input: { targetAgentId: string }) => ({
      items: [{
        id: `agent-turn-${input.targetAgentId}`,
        role: 'agent' as const,
        targetAgentId: input.targetAgentId,
        authorLabel: input.targetAgentId,
        text: `<orquesta_foundation_receipt version="1" agent_id="${input.targetAgentId}" status="accepted" />`,
        createdAt: '2026-08-25T00:00:00.000Z',
        evidenceLabel: 'test',
        turnId: `turn-${input.targetAgentId}`
      }],
      nextCursor: null
    }));
    const writerLease = new ProjectWriterLease();
    await writerLease.select(root, selection.projectId);
    try {
      const service = await ProjectBootstrapPlacementService.create({
        productRoot: PRODUCT_ROOT,
        projectRoot: root,
        projectId: selection.projectId,
        runtime: { sendMessage, readTurnStatus, listConversation } as Pick<
          DesktopCodexService,
          'sendMessage' | 'readTurnStatus' | 'listConversation'
        >
      });
      expect(service.runtime_binding_sha256).toBe(afterRestart.runtimeEvidence?.sha256);
      await expect(service.bootstrap({ bootstrapId: 'binding-restart-proof' }))
        .resolves.toMatchObject({ status: 'ready' });
    } finally {
      await writerLease.release();
    }

    const ready = await inspectSelectedProjectBootstrap(selection);
    expect(ready.classification).toMatchObject({ status: 'ready' });
    expect(ready.runtimeEvidence?.sha256).toBe(afterRestart.runtimeEvidence?.sha256);
  });

  test('rejects a foreign project binding before any bootstrap write', async () => {
    const root = await runtimeProject();
    await establishRuntimeBinding({
      rootPath: root,
      projectId: 'foreign-project',
      launchContext: { source: 'standalone', callingThreadId: null }
    });
    const bindingPath = path.join(root, '.orquesta', 'state', 'runtime-binding.json');
    const before = await readFile(bindingPath);

    await expect(prepareSelectedProjectBootstrap(
      { rootPath: root, projectId: 'project-1' },
      async () => []
    )).rejects.toThrow('runtime_binding_project_mismatch');
    expect(await readFile(bindingPath)).toEqual(before);
    await expect(access(path.join(root, '.orquesta', 'state', 'organization.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('rejects a tampered root binding byte-stably before any bootstrap write', async () => {
    const root = await runtimeProject();
    await establishRuntimeBinding({
      rootPath: root,
      projectId: 'project-1',
      launchContext: { source: 'standalone', callingThreadId: null }
    });
    const evidence = await readRuntimeBindingEvidence(root);
    if (!evidence) throw new Error('runtime binding was not created');
    const tampered = JSON.parse(await readFile(evidence.filePath, 'utf8')) as Record<string, unknown>;
    tampered.project_root_fingerprint = '0'.repeat(64);
    await writeFile(evidence.filePath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');
    const before = await readFile(evidence.filePath);

    await expect(prepareSelectedProjectBootstrap(
      { rootPath: root, projectId: 'project-1' },
      async () => []
    )).rejects.toThrow('runtime_binding_project_mismatch');
    expect(await readFile(evidence.filePath)).toEqual(before);
    await expect(access(path.join(root, '.orquesta', 'state', 'organization.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('keeps unsupported Organization authority byte-stable and returns unsupported', async () => {
    const root = await runtimeProject();
    const agentsPath = path.join(root, '.orquesta', 'state', 'agents.json');
    await writeFile(agentsPath, '{"schema_version":4}\n', 'utf8');
    const events: Array<Record<string, unknown>> = [];
    let inbound: ((message: unknown) => void) | null = null;
    const transport: DesktopCoreTransport = {
      postMessage: (event) => events.push(event as unknown as Record<string, unknown>),
      onMessage: (listener) => { inbound = listener; },
      exit: vi.fn()
    };
    const runtime = {
      subscribe: vi.fn(),
      subscribeApprovals: vi.fn(),
      subscribeApprovalExpirations: vi.fn(),
      listProjectThreads: vi.fn(async () => []),
      selectAttachmentAuthority: vi.fn(async () => undefined),
      clearAttachmentAuthority: vi.fn(),
      shutdown: vi.fn(async () => undefined)
    } as unknown as DesktopCodexService;
    runDesktopCore(runtime, transport);
    if (!inbound) throw new Error('Core transport was not installed');

    inbound({
      type: 'repository.select',
      correlationId: 'select-1',
      projectId: 'project-1',
      rootPath: root,
      attachmentSealedRoot: 'C:\\private-attachment-sealed-root'
    });
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: 'repository.snapshot.result', correlationId: 'select-1'
    })));
    expect(runtime.selectAttachmentAuthority).toHaveBeenCalledWith('C:\\private-attachment-sealed-root');
    expect(JSON.stringify(events)).not.toContain('private-attachment-sealed-root');
    inbound({ type: 'project.bootstrap', correlationId: 'bootstrap-1' });
    await vi.waitFor(() => expect(events).toContainEqual({
      type: 'project.bootstrap.result',
      correlationId: 'bootstrap-1',
      result: {
        status: 'unsupported',
        no_write: true,
        reason: 'organization_authority_schema_unsupported',
        classification: 'unsupported'
      }
    }));

    await expect(readFile(agentsPath, 'utf8')).resolves.toBe('{"schema_version":4}\n');
    await expect(access(path.join(root, '.orquesta', 'state', 'runtime-binding.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(path.join(root, '.orquesta', 'state', 'runtime', 'project-writer-v1.lock')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    inbound({ type: 'core.shutdown' });
    await vi.waitFor(() => expect(runtime.shutdown).toHaveBeenCalledOnce());
    expect(runtime.clearAttachmentAuthority).toHaveBeenCalledOnce();
  });

  test('does not project a private attachment root from repository selection failure', async () => {
    const root = await runtimeProject();
    await writeFile(path.join(root, '.orquesta', 'state', 'roles.json'), '{"schema_version":2}\n', 'utf8');
    const privateRoot = path.join(root, 'PRIVATE_ATTACHMENT_ROOT_SENTINEL');
    const events: Array<Record<string, unknown>> = [];
    let inbound: ((message: unknown) => void) | null = null;
    const transport: DesktopCoreTransport = {
      postMessage: (event) => events.push(event as unknown as Record<string, unknown>),
      onMessage: (listener) => { inbound = listener; },
      exit: vi.fn()
    };
    const runtime = {
      subscribe: vi.fn(),
      subscribeApprovals: vi.fn(),
      subscribeApprovalExpirations: vi.fn(),
      listProjectThreads: vi.fn(async () => []),
      selectAttachmentAuthority: vi.fn(async () => {
        throw new Error(`EACCES: permission denied, lstat '${privateRoot}'`);
      }),
      clearAttachmentAuthority: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined)
    } as unknown as DesktopCodexService;
    runDesktopCore(runtime, transport);
    if (!inbound) throw new Error('Core transport was not installed');

    inbound({
      type: 'repository.select',
      correlationId: 'select-private-root-failure',
      projectId: 'project-1',
      rootPath: root,
      attachmentSealedRoot: privateRoot
    });
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: 'runtime.request.failed',
      correlationId: 'select-private-root-failure',
      reason: 'attachment_root_unavailable'
    })));
    expect(JSON.stringify(events)).not.toContain(privateRoot);
    expect(JSON.stringify(events)).not.toContain('PRIVATE_ATTACHMENT_ROOT_SENTINEL');

    inbound({ type: 'core.shutdown' });
    await vi.waitFor(() => expect(runtime.shutdown).toHaveBeenCalledOnce());
  });

  test('routes internal approvals without swallowing an external approval when no writer lease is selected', async () => {
    const events: Array<Record<string, unknown>> = [];
    let approvalListener: ((approval: RuntimeApprovalRequest) => void) | null = null;
    const transport: DesktopCoreTransport = {
      postMessage: (event) => events.push(event as unknown as Record<string, unknown>),
      onMessage: vi.fn(),
      exit: vi.fn()
    };
    const runtime = {
      subscribe: vi.fn(),
      subscribeApprovals: vi.fn((listener: (approval: RuntimeApprovalRequest) => void) => {
        approvalListener = listener;
      }),
      subscribeApprovalExpirations: vi.fn()
    } as unknown as DesktopCodexService;
    const inspectionHandler = vi.spyOn(InspectionRunController.prototype, 'handleRuntimeApproval')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('internal-handler-failed'));
    const workflowHandler = vi.spyOn(WorkflowRunController.prototype, 'handleRuntimeApproval')
      .mockResolvedValue(false);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    runDesktopCore(runtime, transport);
    if (!approvalListener) throw new Error('Approval listener was not installed');
    const approval = (requestId: string): RuntimeApprovalRequest => ({
      projectId: 'repo-1',
      correlationId: `correlation-${requestId}`,
      requestId,
      providerConnectionId: 'provider-connection-1',
      method: 'item/fileChange/requestApproval',
      threadId: `thread-${requestId}`,
      turnId: `turn-${requestId}`,
      targetAgentId: 'orchestrator',
      requestedEffect: { kind: 'file_change', itemId: `item-${requestId}` },
      reason: 'write requested',
      responseOptions: ['accept', 'decline'],
      actionFingerprint: 'a'.repeat(64)
    });

    approvalListener(approval('internal'));
    await vi.waitFor(() => expect(inspectionHandler).toHaveBeenCalledTimes(1));
    expect(events.filter((event) => event.type === 'runtime.approval.requested')).toHaveLength(0);

    const external = approval('external');
    approvalListener(external);
    await vi.waitFor(() => expect(events).toContainEqual({
      type: 'runtime.approval.requested', approval: external
    }));
    expect(workflowHandler).toHaveBeenCalledTimes(1);

    approvalListener(approval('failed-internal'));
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledWith(
      'Runtime approval routing failed closed', expect.objectContaining({ message: 'internal-handler-failed' })
    ));
    expect(events.filter((event) => event.type === 'runtime.approval.requested')).toHaveLength(1);
  });
});

describe('project message delivery storage activation', () => {
  test('opens a new P3 project, sends its first assistant message and reopens without Foundation turns', async () => {
    const root = await runtimeProject(), projectId = 'project-1';
    vi.stubEnv('ORQUESTA_NEXT_RUNTIME_DIST', PRODUCT_ROOT);
    const events: Array<Record<string, unknown>> = [];
    let inbound!: (message: unknown) => void;
    const sendMessage = vi.fn(async (input: DesktopRuntimeSendInput) => {
      const threadId = input.threadId ?? `thread-${input.targetAgentId}`;
      const turnId = input.prepareConversation ? `turn-${input.messageId}` : `turn-${input.targetAgentId}`;
      if (input.prepareConversation) {
        const prepared = await input.prepareConversation(await dispatchActionFingerprintForSend(input));
        expect(prepared.messageSource).toBe('human');
        await input.onThreadReady?.(threadId);
        await prepared.applied(threadId, turnId);
      }
      return { threadId, turnId };
    });
    const runtime = {
      subscribe: vi.fn(), subscribeApprovals: vi.fn(), subscribeApprovalExpirations: vi.fn(),
      selectAttachmentAuthority: vi.fn(), clearAttachmentAuthority: vi.fn(), shutdown: vi.fn(),
      listProjectThreads: vi.fn(async () => []),
      migrateMessageDeliveryStorage: vi.fn(migrateLegacyMessageLedger),
      sendMessage,
      readTurnStatus: vi.fn(async () => 'completed'),
      listConversation: vi.fn(async ({ targetAgentId }: { targetAgentId: string }) => ({ items: [{
        id: `receipt-${targetAgentId}`, role: 'agent', targetAgentId, authorLabel: targetAgentId,
        text: `<orquesta_foundation_receipt version="1" agent_id="${targetAgentId}" status="accepted" />`,
        createdAt: '2026-09-05T00:00:00.000Z', evidenceLabel: 'test', turnId: `turn-${targetAgentId}`,
      }], nextCursor: null })),
    };
    const start = () => runDesktopCore(runtime as unknown as DesktopCodexService, {
      postMessage: event => events.push(event as unknown as Record<string, unknown>),
      onMessage: listener => { inbound = listener; }, exit: vi.fn(),
    });
    const request = async (type: string, fields: Record<string, unknown> = {}) => {
      const correlationId = `auto-assistant-${events.length}`;
      inbound({ type, correlationId, ...fields });
      await vi.waitFor(() => expect(events.some(event => event.correlationId === correlationId)).toBe(true), { timeout: 5000 });
      const result = events.find(event => event.correlationId === correlationId)!;
      expect(result.type, JSON.stringify(result)).not.toBe('runtime.request.failed');
      return result;
    };
    const open = async () => {
      await request('repository.select', { rootPath: root, projectId, attachmentSealedRoot: path.join(root, 'attachments') });
      return (await request('project.bootstrap')).result;
    };
    const stop = async () => {
      const count = events.filter(event => event.type === 'core.stopped').length;
      inbound({ type: 'core.shutdown' });
      await vi.waitFor(() => expect(events.filter(event => event.type === 'core.stopped')).toHaveLength(count + 1));
    };
    const send = (targetAgentId: string, messageId: string, text: string) => request('runtime.send', {
      rootPath: root, projectId, targetAgentId, threadId: null, messageId, text, attachments: [], selectedContextIds: [],
      actionFingerprint: 'a'.repeat(64),
    });
    start();
    try {
      expect(await open()).toMatchObject({ status: 'ready', no_write: false });
      const snapshot = (await request('repository.get-snapshot')).snapshot as { agents: Array<{ id: string }> };
      expect(snapshot.agents.map(agent => agent.id)).toEqual(expect.arrayContaining(['p3-assistant', 'orchestrator', 'orquesta-admin', 'user-support']));
      expect(sendMessage).not.toHaveBeenCalled();
      expect(runtime.readTurnStatus).not.toHaveBeenCalled();

      expect(await send('p3-assistant', 'first-human', '最初の相談です')).toMatchObject({
        type: 'runtime.dispatch.accepted', threadId: 'thread-p3-assistant', turnId: 'turn-first-human'
      });
      expect(sendMessage.mock.calls.map(([input]) => [input.targetAgentId, input.threadId, input.text]))
        .toEqual([['p3-assistant', null, '最初の相談です']]);

      await stop();
      start();
      expect(await open()).toMatchObject({ status: 'ready', no_write: true });
      expect(sendMessage).toHaveBeenCalledOnce();
      expect(await send('p3-assistant', 'second-human', '相談の続きです')).toMatchObject({
        type: 'runtime.dispatch.accepted', threadId: 'thread-p3-assistant', turnId: 'turn-second-human'
      });
      expect(sendMessage.mock.calls[1][0].threadId).toBe('thread-p3-assistant');

      expect((await send('orquesta-admin', 'first-luca', '設定を教えてください')).type).toBe('runtime.dispatch.accepted');
      expect(sendMessage.mock.calls.slice(2).map(([input]) => input.targetAgentId)).toEqual(['orquesta-admin', 'orquesta-admin']);
      expect(sendMessage.mock.calls[3][0].threadId).toBe('thread-orquesta-admin');
      expect((await request('project.bootstrap')).result).toMatchObject({ status: 'ready', no_write: true });
      expect(sendMessage).toHaveBeenCalledTimes(4);
    } finally {
      await stop();
    }
  }, 15000);

  test('routes assistant initialization, edits and intake through the selected Core writer', async () => {
    const root = await runtimeProject();
    await establishRuntimeBinding({ rootPath: root, projectId: 'project-1', launchContext: { source: 'standalone', callingThreadId: null } });
    await new SessionBindingStore().initializeFresh({ rootPath: root, projectId: 'project-1' });
    // Only activation is stubbed: the conversation files, CAS, intake journal,
    // SessionBinding and Core request/response protocol below are real.
    vi.spyOn(ProjectWriterLease.prototype, 'runSelected').mockImplementation(async operation => operation({ rootPath: root, projectId: 'project-1' } as never));
    vi.spyOn(ProjectWriterLease.prototype, 'run').mockImplementation(async (rootPath, projectId, operation) => {
      expect(rootPath).toBe(root); expect(projectId).toBe('project-1'); return operation(root);
    });
    vi.spyOn(RepositoryRuntime.prototype, 'refresh').mockResolvedValue(undefined as never);
    const events: Array<Record<string, unknown>> = [];
    let inbound!: (message: unknown) => void;
    const runtime = { subscribe: vi.fn(), subscribeApprovals: vi.fn(), subscribeApprovalExpirations: vi.fn(),
      clearAttachmentAuthority: vi.fn(), shutdown: vi.fn(),
      sendMessage: vi.fn(async input => {
        expect(input.targetAgentId).toBe('p3-assistant');
        expect(input.threadId).toBeNull();
        const prepared = await input.prepareConversation('a'.repeat(64));
        expect(prepared.instructions).toContain('結論から話す');
        await input.onThreadReady('assistant-core-thread');
        await prepared.applied('assistant-core-thread', 'assistant-core-turn');
        return { threadId: 'assistant-core-thread', turnId: 'assistant-core-turn' };
      }) } as unknown as DesktopCodexService;
    runDesktopCore(runtime, { postMessage: event => events.push(event as unknown as Record<string, unknown>), onMessage: listener => { inbound = listener; }, exit: vi.fn() });
    const request = async (type: string, fields: Record<string, unknown> = {}) => {
      const correlationId = `p3-${events.length}`;
      inbound({ type, correlationId, rootPath: root, projectId: 'project-1', ...fields });
      await vi.waitFor(() => expect(events.some(event => event.correlationId === correlationId)).toBe(true));
      const result = events.find(event => event.correlationId === correlationId)!;
      expect(result.type, JSON.stringify(result)).not.toBe('runtime.request.failed');
      return result;
    };
    try {
      const initial = await request('assistant.initialize');
      const revision = (initial.context as { savedRevision: string }).savedRevision;
      await request('assistant.context.save', { text: '結論から話す', expectedRevision: revision });
      const context = await request('assistant.context.read');
      expect(context.context).toMatchObject({ instructions: { text: '結論から話す' }, applicationState: 'not_started' });
      expect((await request('assistant.requests.read')).requests).toEqual([]);
      const intake = await request('assistant.requests.update', { update: {
        operationId: 'request-ui-1', requestId: null, expectedRevision: 0, status: 'draft',
        title: 'ヘッダー', scope: '重複名のみ', decisions: '', openQuestions: '色は未決', targetFlow: '', authorizationQuote: null,
      } });
      expect(intake.requests).toEqual([expect.objectContaining({ status: 'draft', executionState: 'not_dispatched' })]);
      await request('runtime.send', { targetAgentId: 'p3-assistant', threadId: null, text: '相談です', attachments: [], selectedContextIds: [],
        messageId: 'assistant-core-message', actionFingerprint: 'a'.repeat(64) });
      expect(runtime.sendMessage).toHaveBeenCalledOnce();
      const applied = await request('assistant.context.read');
      expect(applied.context).toMatchObject({ applicationState: 'applied' });
    } finally {
      inbound({ type: 'core.shutdown' });
      await vi.waitFor(() => expect(runtime.shutdown).toHaveBeenCalled());
    }
  });

  test('resumes a dependent assignment while keeping discussion open and reads the exact reported files', async () => {
    const root = await runtimeProject(), projectId = 'project-1';
    vi.stubEnv('ORQUESTA_NEXT_RUNTIME_DIST', PRODUCT_ROOT);
    const ledger = new MessageLedger();
    type Turn = { input: DesktopRuntimeSendInput; threadId: string; status: string; reply: string };
    const turns = new Map<string, Turn>();
    const artifactPaths = ['notes.txt', 'summary.txt'];
    let inbound!: (message: unknown) => void, notify!: (event: RuntimeNotification) => void;
    let events: Array<Record<string, unknown>> = [], requestCount = 0;
    let failReviewRead = true;
    const agent = (id: string) => ({
      id, title: id, specialty: id, existingAgentId: null, model: null, effort: null, contextRefs: [], requiredSkills: [], requiredTools: [],
    });
    const proposal = { summary: 'Collect notes and prepare a summary', acceptanceCriteria: ['Both files exist'], openQuestions: [],
      specialists: [agent('Research'), agent('Writing')],
      steps: [
        { id: 'notes', title: 'Collect notes', description: 'Write notes.txt', specialistId: 'Research', dependsOn: [] },
        { id: 'summary', title: 'Summarize', description: 'Read notes.txt and write summary.txt', specialistId: 'Writing', dependsOn: ['notes'] },
      ] };
    const runtime = {
      subscribe: vi.fn((listener: typeof notify) => { notify = listener; }),
      subscribeApprovals: vi.fn(), subscribeApprovalExpirations: vi.fn(), selectAttachmentAuthority: vi.fn(),
      clearAttachmentAuthority: vi.fn(), shutdown: vi.fn(), listProjectThreads: vi.fn(async () => []),
      migrateMessageDeliveryStorage: vi.fn(migrateLegacyMessageLedger),
      getRuntimeInfo: vi.fn(async () => ({ models: [{ id: 'fixture-model', supportedReasoningEfforts: [] }] })),
      getRoleCapabilities: vi.fn(async () => ({ skills: [], tools: [] })),
      readTurnStatus: vi.fn(async (_threadId: string, turnId: string) => turns.get(turnId)?.status ?? 'completed'),
      isThreadBusy: vi.fn(async (threadId: string) => Array.from(turns.values()).some(turn => turn.threadId === threadId && turn.status === 'inProgress')),
      listConversation: vi.fn(async ({ targetAgentId, threadId, cursor }: { targetAgentId: string; threadId: string; cursor?: string | null }) => {
        const reviews = [...turns].filter(([, turn]) => turn.threadId === threadId && turn.reply);
        const message = (turnId: string, text: string) => ({ id: `item-${turnId}`, role: 'agent', targetAgentId, text, turnId });
        if (!reviews.length) return { items: [message(`turn-${targetAgentId}`, `<orquesta_foundation_receipt version="1" agent_id="${targetAgentId}" status="accepted" />`)], nextCursor: null };
        if (failReviewRead) throw new Error('Disconnected during review readback');
        return cursor ? { items: reviews.map(([id, turn]) => message(id, turn.reply)), nextCursor: null }
          : { items: [message('later-direct-chat', 'A later unrelated answer')], nextCursor: 'older' };
      }),
      sendMessage: vi.fn(async (input: DesktopRuntimeSendInput) => {
        const threadId = input.threadId ?? `thread-${input.targetAgentId}`;
        if (!input.prepareConversation) return { threadId, turnId: `turn-${input.targetAgentId}` }; // Foundation.
        const turnId = `turn-${input.correlationId}`;
        const actionFingerprint = await dispatchActionFingerprintForSend(input);
        const delivery = { rootPath: root, projectId, messageId: input.messageId!, correlationId: input.correlationId,
          targetAgentId: input.targetAgentId, actionFingerprint };
        await ledger.record({ ...delivery, threadId: null, turnId: null, state: 'queued' });
        await ledger.record({ ...delivery, threadId, turnId: null, state: 'thread_ready' });
        await input.onThreadReady?.(threadId);
        const prepared = await input.prepareConversation(actionFingerprint);
        await ledger.record({ ...delivery, threadId, turnId: null, state: 'turn_starting' });
        await ledger.record({ ...delivery, threadId, turnId, state: 'turn_started' });
        const turn = { input, threadId, status: 'completed', reply: '' };
        turns.set(turnId, turn);
        const tools = prepared.bindTools({ threadId, turnId } as never);
        const call = async (tool: string, args: unknown) => {
          const { response } = await tools.handle({ tool, arguments: args } as never);
          expect(response.success, JSON.stringify(response)).toBe(true);
        };
        if (input.correlationId === 'entrust') {
          await call('orquesta_request_update', { operationId: 'entrust-once', requestId: null, expectedRevision: 0,
            status: 'confirmed', title: 'Project brief', scope: 'Write both files', decisions: '', openQuestions: '', targetFlow: 'coordinator:work',
            executionMode: 'execute', authorizationQuote: input.text });
        } else if (input.correlationId.startsWith('PLAN-')) {
          await call('orquesta_assignment_propose', proposal);
        } else if (input.correlationId.endsWith('-review')) {
          turn.reply = JSON.stringify({ accepted: true, summary: 'Verified the submission', revisionInstructions: null });
          turn.status = 'inProgress';
        } else if (input.correlationId.startsWith('EXEC-')) {
          const researching = prepared.instructions.includes('Collect notes');
          const file = artifactPaths[researching ? 0 : 1];
          if (!researching) expect(await readFile(path.join(root, 'notes.txt'), 'utf8')).toBe('Result for notes.txt');
          await writeFile(path.join(root, file), `Result for ${file}`);
          await call('orquesta_specialist_result', { summary: `Submitted ${file}`, outcome: 'completed', artifacts: [file], checks: ['Read back the file'] });
          turn.status = 'inProgress';
        }
        await tools.expire('fixture');
        return { threadId, turnId };
      }),
    };
    const startCore = () => {
      events = [];
      runDesktopCore(runtime as unknown as DesktopCodexService, {
        postMessage: event => events.push(event as unknown as Record<string, unknown>),
        onMessage: listener => { inbound = listener; }, exit: vi.fn(),
      });
    };
    const request = async (type: string, fields: Record<string, unknown> = {}, correlationId = `call-${++requestCount}`) => {
      inbound({ type, correlationId, ...fields });
      await vi.waitFor(() => expect(events.some(event => event.correlationId === correlationId)).toBe(true), { timeout: 5000 });
      return events.find(event => event.correlationId === correlationId)!;
    };
    const project = { projectId, rootPath: root };
    const activate = async () => {
      await request('repository.select', { ...project, attachmentSealedRoot: path.join(root, 'attachments') });
      expect((await request('project.bootstrap')).result).toMatchObject({ status: 'ready' });
    };
    const readRequests = async () => (await request('assistant.requests.read', project)).requests as AssistantRequestItem[];
    const sendHuman = (id: string, targetAgentId: string) => request('runtime.send', {
      ...project, threadId: null, targetAgentId, text: 'Please carry out these two steps', attachments: [],
      messageId: id, actionFingerprint: 'a'.repeat(64), selectedContextIds: [],
    }, id);
    const reconnect = () => notify({ kind: 'provider_connection', state: 'connected', providerConnectionId: 'fixture-reconnect' });
    const finishPending = async (phase: 'work' | 'review') => {
      let pending: Turn | undefined;
      await vi.waitFor(() => {
        const turn = [...turns.values()].find(candidate => candidate.status === 'inProgress'
          && candidate.input.correlationId.startsWith('EXEC-') && candidate.input.correlationId.endsWith('-review') === (phase === 'review'));
        expect(turn).toBeDefined();
        pending = turn!;
      }, { timeout: 6000 });
      pending!.status = 'completed';
    };
    const stop = async () => {
      const calls = runtime.shutdown.mock.calls.length;
      inbound({ type: 'core.shutdown' });
      await vi.waitFor(() => expect(runtime.shutdown).toHaveBeenCalledTimes(calls + 1));
      await vi.waitFor(() => expect(events.some(event => event.type === 'core.stopped')).toBe(true));
    };
    startCore();
    try {
      expect((await request('repository.select', { ...project, attachmentSealedRoot: path.join(root, 'attachments') })).type).toBe('repository.snapshot.result');
      expect((await request('project.bootstrap')).result).toMatchObject({ status: 'ready' });
      expect((await sendHuman('entrust', 'p3-assistant')).type).toBe('runtime.dispatch.accepted');
      await vi.waitFor(() => expect([...turns.values()].some(turn =>
        turn.status === 'inProgress' && turn.input.targetAgentId.startsWith('p3-specialist'))).toBe(true), { timeout: 8000 });
      expect((await sendHuman('continue-discussion', 'p3-assistant')).type).toBe('runtime.dispatch.accepted');
      await expect(access(path.join(root, 'summary.txt'))).rejects.toThrow();
      await finishPending('work');
      reconnect();
      await finishPending('review');
      reconnect();
      await vi.waitFor(() => expect(runtime.listConversation.mock.calls.some(([read]) => read.targetAgentId === 'p3-coordinator')).toBe(true));
      await stop();
      failReviewRead = false;
      startCore();
      await activate();
      await finishPending('work');
      reconnect();
      await finishPending('review');
      reconnect();
      let output: NonNullable<OrchestrationConversationItem['outputs']> = [];
      await vi.waitFor(async () => {
        const [item] = await readRequests();
        expect(item.execution?.state).toBe('completed');
        const results = item.conversation?.filter(entry => entry.kind === 'result');
        expect(results).toHaveLength(1);
        expect(results?.[0]).toMatchObject({ targetAgentId: 'p3-assistant', title: 'Project brief', requestRevision: 1 });
        output = results?.[0].outputs ?? [];
        expect(output.map(entry => [entry.title, entry.agentLabel, entry.artifacts[0]?.path])).toEqual([
          ['Collect notes', 'Research', 'notes.txt'], ['Summarize', 'Writing', 'summary.txt'],
        ]);
      }, { timeout: 8000 });
      expect(runtime.sendMessage.mock.calls.filter(([input]) => input.correlationId.startsWith('EXEC-'))).toHaveLength(4);
      expect((await sendHuman('talk-to-writer', output[1].agentId)).type).toBe('runtime.dispatch.accepted');
      const artifact = { executionId: output[1].executionId, attempt: output[1].attempt, path: 'summary.txt' };
      expect((await request('assistant.artifact.read', { ...project, artifact })).artifact).toEqual({ path: 'summary.txt', text: 'Result for summary.txt' });
      expect((await request('assistant.artifact.read', { ...project, artifact: { ...artifact, path: 'notes.txt' } })).type).toBe('runtime.request.failed');
      await writeFile(path.join(root, 'summary.txt'), 'Changed later');
      expect((await request('assistant.artifact.read', { ...project, artifact })).reason).toMatch(/changed since submission/i);
    } finally {
      await stop();
    }
  }, 30000);

  test('a later returns request reuses the pricing specialist, their instructions and their accepted work', async () => {
    const root = await runtimeProject(), projectId = 'project-1';
    const project = { rootPath: root, projectId };
    vi.stubEnv('ORQUESTA_NEXT_RUNTIME_DIST', PRODUCT_ROOT);
    const ledger = new MessageLedger();
    const replies = new Map<string, { threadId: string; turnId: string; text: string }>();
    const events: Array<Record<string, unknown>> = [];
    let inbound!: (message: unknown) => void;
    let notify!: (event: RuntimeNotification) => void;
    let requestCount = 0;
    let accountingId = '';
    const first = '価格表示を直して。別担当で告知メモも作って。';
    const second = '前に担当した会計の人に、返品も頼んで。';
    const person = (id: string, title: string, specialty: string, existingAgentId: string | null = null) =>
      ({ id, title, specialty, existingAgentId, model: null, effort: null, contextRefs: [], requiredSkills: [], requiredTools: [] });
    const step = (id: string, title: string, specialistId: string) =>
      ({ id, title, description: title, specialistId, dependsOn: [] });
    const runtime = {
      subscribe: vi.fn((listener: typeof notify) => { notify = listener; }),
      subscribeApprovals: vi.fn(), subscribeApprovalExpirations: vi.fn(), selectAttachmentAuthority: vi.fn(),
      clearAttachmentAuthority: vi.fn(), shutdown: vi.fn(), listProjectThreads: vi.fn(async () => []),
      migrateMessageDeliveryStorage: vi.fn(migrateLegacyMessageLedger),
      getRuntimeInfo: vi.fn(async () => ({ models: [{ id: 'fixture-model', supportedReasoningEfforts: [] }] })),
      getRoleCapabilities: vi.fn(async () => ({ skills: [], tools: [] })),
      readTurnStatus: vi.fn(async () => 'completed'),
      listConversation: vi.fn(async ({ targetAgentId, threadId }: { targetAgentId: string; threadId: string }) => {
        const messages = [...replies.values()].filter(reply => reply.threadId === threadId);
        return { items: (messages.length ? messages : [{
          turnId: `turn-${targetAgentId}`,
          text: `<orquesta_foundation_receipt version="1" agent_id="${targetAgentId}" status="accepted" />`,
        }]).map(item => ({ ...item, id: `item-${item.turnId}`, role: 'agent', targetAgentId })), nextCursor: null };
      }),
      sendMessage: vi.fn(async (input: DesktopRuntimeSendInput) => {
        const threadId = input.threadId ?? `thread-${input.targetAgentId}`;
        if (!input.prepareConversation) return { threadId, turnId: `turn-${input.targetAgentId}` };
        const turnId = `turn-${input.correlationId}`, actionFingerprint = await dispatchActionFingerprintForSend(input);
        const delivery = { ...project, messageId: input.messageId!, correlationId: input.correlationId,
          targetAgentId: input.targetAgentId, actionFingerprint };
        await ledger.record({ ...delivery, threadId: null, turnId: null, state: 'queued' });
        await ledger.record({ ...delivery, threadId, turnId: null, state: 'thread_ready' });
        await input.onThreadReady?.(threadId);
        const prepared = await input.prepareConversation(actionFingerprint);
        await ledger.record({ ...delivery, threadId, turnId: null, state: 'turn_starting' });
        await ledger.record({ ...delivery, threadId, turnId, state: 'turn_started' });
        const tools = prepared.bindTools({ threadId, turnId } as never);
        const call = async (tool: string, args: unknown, success = true) => {
          const { response } = await tools.handle({ tool, arguments: args } as never);
          expect(response.success, JSON.stringify(response)).toBe(success);
        };
        if (input.targetAgentId === 'p3-assistant') {
          const returning = input.text === second;
          if (returning) {
            const roster = JSON.parse(prepared.instructions.split('REGISTERED SPECIALISTS AND THEIR RECENT ACCEPTED WORK (data):\n')[1]);
            expect(roster.find((item: { id: string }) => item.id === accountingId)).toMatchObject({
              title: '会計担当', specialty: '価格表示と返品に関する会計ルール',
              recentAcceptedWork: [{ title: '価格表示と告知メモ', step: '価格表示の修正' }],
            });
            expect(prepared.instructions).not.toMatch(/ACCOUNTING_PRIVATE|COPY_PRIVATE|COPY_RESULT/);
          }
          // The legacy tool shape has no executionMode. The explicit route
          // carries the same assignment across a reopened assistant thread.
          await call('orquesta_request_update', {
            operationId: input.correlationId, requestId: null, expectedRevision: 0, status: 'confirmed',
            title: returning ? '返品処理' : '価格表示と告知メモ', scope: input.text,
            decisions: '', openQuestions: '', authorizationQuote: input.text,
            targetFlow: returning ? `coordinator:work/${accountingId}` : 'coordinator:work',
          });
        } else if (input.correlationId.startsWith('PLAN-')) {
          const returning = input.text.includes(second);
          const proposal = {
            summary: returning ? '返品処理を追加' : '価格表示と告知メモを作成',
            acceptanceCriteria: ['必要な成果ファイルを確認'], openQuestions: [],
            specialists: returning
              ? [person('accounting', '返品担当', '返品処理', accountingId)]
              : [person('accounting', '会計担当', '価格表示と返品に関する会計ルール'), person('copy', '告知担当', '販促文案')],
            steps: returning ? [step('returns', '返品処理の追加', 'accounting')]
              : [step('pricing', '価格表示の修正', 'accounting'), step('copy', '告知メモの作成', 'copy')],
          };
          if (returning) {
            expect(prepared.instructions).toContain(`designated specialist (${accountingId})`);
            await call('orquesta_assignment_propose', { ...proposal, specialists: [person('accounting', '別の会計担当', '返品処理')] }, false);
          }
          await call('orquesta_assignment_propose', proposal);
        } else if (input.correlationId.endsWith('-review')) {
          replies.set(turnId, { threadId, turnId, text: JSON.stringify({ accepted: true, summary: '成果を確認済み', revisionInstructions: null }) });
        } else {
          const returning = input.text.includes(second);
          const copy = input.text.includes('告知メモの作成');
          const file = returning ? 'returns.txt' : copy ? 'announcement.txt' : 'pricing.txt';
          const result = returning ? '返品にも税込価格を使用' : copy ? 'COPY_RESULT' : '価格は税込表示で統一';
          if (returning) {
            expect(input.targetAgentId).toBe(accountingId);
            expect(input.threadId).toBe(`thread-${accountingId}`);
            expect(prepared.instructions).toContain('価格表示と返品に関する会計ルール');
            expect(prepared.instructions).toContain('ACCOUNTING_PRIVATE');
            expect(prepared.instructions).toContain('ACCOUNTING_MEMORY');
            expect(prepared.instructions).toContain('価格は税込表示で統一');
            expect(prepared.instructions).toContain('pricing.txt');
            expect(prepared.instructions).not.toMatch(/COPY_PRIVATE|COPY_RESULT|announcement\.txt/);
            expect(await readFile(path.join(root, 'pricing.txt'), 'utf8')).toBe('価格は税込表示で統一');
          }
          await writeFile(path.join(root, file), result);
          await call('orquesta_specialist_result', { summary: result, outcome: 'completed', artifacts: [file], checks: ['成果ファイルを確認'] });
        }
        await tools.expire('fixture');
        await ledger.record({ ...delivery, threadId, turnId, state: 'completed' });
        notify({ kind: 'provider_connection', state: 'connected', providerConnectionId: 'fixture' });
        return { threadId, turnId };
      }),
    };
    const request = async (type: string, fields: Record<string, unknown> = {}, correlationId = `call-${++requestCount}`) => {
      inbound({ type, correlationId, ...fields });
      await vi.waitFor(() => expect(events.some(event => event.correlationId === correlationId)).toBe(true), { timeout: 5000 });
      return events.find(event => event.correlationId === correlationId)!;
    };
    const open = async () => {
      runDesktopCore(runtime as unknown as DesktopCodexService, {
        postMessage: event => events.push(event as unknown as Record<string, unknown>),
        onMessage: listener => { inbound = listener; }, exit: vi.fn(),
      });
      await request('repository.select', { ...project, attachmentSealedRoot: path.join(root, 'attachments') });
      expect((await request('project.bootstrap')).result).toMatchObject({ status: 'ready' });
    };
    const stop = async () => {
      const count = events.filter(event => event.type === 'core.stopped').length;
      inbound({ type: 'core.shutdown' });
      await vi.waitFor(() => expect(events.filter(event => event.type === 'core.stopped')).toHaveLength(count + 1));
    };
    const sendHuman = (messageId: string, text: string) => request('runtime.send', {
      ...project, threadId: null, targetAgentId: 'p3-assistant', text, attachments: [], selectedContextIds: [],
      messageId, actionFingerprint: 'a'.repeat(64),
    }, messageId);
    const completed = async (title: string) => {
      let result!: AssistantRequestItem;
      await vi.waitFor(async () => {
        const items = (await request('assistant.requests.read', project)).requests as AssistantRequestItem[];
        result = items.find(item => item.title === title)!;
        expect(result?.execution?.state).toBe('completed');
      }, { timeout: 8000 });
      return result!;
    };
    await open();
    try {
      expect((await sendHuman('price-display', first)).type).toBe('runtime.dispatch.accepted');
      const initial = await completed('価格表示と告知メモ');
      const outputs = initial.conversation?.find(item => item.kind === 'result')?.outputs ?? [];
      accountingId = outputs.find(item => item.artifacts.some(artifact => artifact.path === 'pricing.txt'))!.agentId;
      const copyId = outputs.find(item => item.artifacts.some(artifact => artifact.path === 'announcement.txt'))!.agentId;
      for (const [targetAgentId, text] of [[accountingId, 'ACCOUNTING_PRIVATE'], [copyId, 'COPY_PRIVATE']]) {
        const { context } = await request('assistant.context.read', { ...project, targetAgentId });
        const expectedRevision = (context as { savedRevision: string }).savedRevision;
        expect((await request('assistant.context.save', { ...project, targetAgentId, text, expectedRevision })).type)
          .toBe('assistant.context.result');
      }
      await writeFile(path.join(root, '.orquesta/context/agents', accountingId, 'MEMORY.md'), 'ACCOUNTING_MEMORY');
      await stop();
      await open();
      runtime.listConversation.mockClear();
      expect((await sendHuman('returns', second)).type).toBe('runtime.dispatch.accepted');
      const followup = await completed('返品処理');
      expect(followup.id).not.toBe(initial.id);
      expect(followup.conversation?.find(item => item.kind === 'result')?.outputs).toEqual([
        expect.objectContaining({ agentId: accountingId, agentLabel: '会計担当',
          artifacts: [expect.objectContaining({ path: 'returns.txt' })] }),
      ]);
      expect(await readFile(path.join(root, 'returns.txt'), 'utf8')).toBe('返品にも税込価格を使用');
      expect(runtime.listConversation.mock.calls.some(([query]) => query.targetAgentId === copyId)).toBe(false);
      const bindings = await new SessionBindingStore().read(root, projectId);
      expect(bindings.status === 'ready' && bindings.state.sessions.filter(item => item.agent_id.startsWith('p3-specialist-'))).toHaveLength(2);
    } finally {
      await stop();
    }
  }, 30_000);

  test('migrates a normal legacy ledger idempotently and leaves it immediately writable', async () => {
    const root = await runtimeProject();
    const legacyPath = path.join(root, '.orquesta', 'state', 'messages.jsonl');
    const backupPath = path.join(root, '.orquesta', 'state', 'messages.migrated-v1.jsonl');
    const source = `${JSON.stringify({
      schema_version: 3,
      message_id: 'message-existing',
      action_fingerprint: 'a'.repeat(64),
      correlation_id: 'message-existing',
      project_id: 'project-1',
      target_agent_id: 'orchestrator',
      thread_id: null,
      turn_id: null,
      state: 'queued',
      observed_at: '2026-08-24T01:00:00.000Z',
      error_code: null
    })}\n`;
    await writeFile(legacyPath, source, 'utf8');
    const migrateMessageDeliveryStorage = vi.fn(migrateLegacyMessageLedger);
    const runtime = { migrateMessageDeliveryStorage };

    await expect(activateProjectMessageDeliveryStorage(runtime, root)).resolves.toMatchObject({
      status: 'completed', no_data_loss: true, backup_path: backupPath, message_count: 1
    });
    await expect(activateProjectMessageDeliveryStorage(runtime, root)).resolves.toMatchObject({
      status: 'not_required', no_data_loss: true, backup_path: backupPath, message_count: 1
    });
    expect(migrateMessageDeliveryStorage).toHaveBeenCalledTimes(2);
    await expect(readFile(backupPath, 'utf8')).resolves.toBe(source);

    const ledger = new MessageLedger({ now: () => new Date('2026-08-24T01:00:01.000Z') });
    await expect(ledger.record({
      rootPath: root,
      messageId: 'message-existing',
      actionFingerprint: 'a'.repeat(64),
      correlationId: 'message-existing',
      projectId: 'project-1',
      targetAgentId: 'orchestrator',
      threadId: 'thread-existing',
      turnId: null,
      state: 'thread_ready'
    })).resolves.toBe(true);
  });

  test('fails closed at activation when legacy and V2 authorities are mixed', async () => {
    const root = await runtimeProject();
    const stateRoot = path.join(root, '.orquesta', 'state');
    const legacyPath = path.join(stateRoot, 'messages.jsonl');
    const backupPath = path.join(stateRoot, 'messages.migrated-v1.jsonl');
    await writeFile(legacyPath, '{}\n', 'utf8');
    await mkdir(path.join(stateRoot, 'message-delivery-v1'), { recursive: true });

    await expect(activateProjectMessageDeliveryStorage({
      migrateMessageDeliveryStorage: migrateLegacyMessageLedger
    }, root)).rejects.toThrow('message_ledger_migration_destination_conflict');
    await expect(readFile(legacyPath, 'utf8')).resolves.toBe('{}\n');
    await expect(access(backupPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

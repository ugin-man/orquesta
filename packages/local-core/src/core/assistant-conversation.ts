import { createHash } from 'node:crypto';
import { AssistantContextStore } from './assistant-context-store';
import { requestIntake, requestUpdateTool } from './assistant-request-intake';
import { readSpecialistRoster, requestedSpecialistId } from './returning-specialists';
import { SessionBindingStore } from './session-binding-store';
import { readRuntimeBindingEvidence } from './runtime-binding-store';
import { P3_ASSISTANT_ID, P3_COORDINATOR_ID, type AssistantRequestUpdate, type ConversationRoleId, type AssistantRequestItem } from '../contracts/p3-assistant';
import type { PreparedConversation } from './desktop-codex-service';
import { projectReadTool, readAssistantProject } from './assistant-project-read';
import { ActiveHumanMessages, directDecisionReadTool, directDecisionRecordTool, readDirectProjectDecisions, recordDirectProjectDecision } from './direct-project-decisions';

export class AssistantConversation {
  private static readonly admissions = new Map<string, Promise<void>>();
  constructor(private readonly onRequest?: (input: { rootPath: string; projectId: string; request: AssistantRequestItem; requestedModel: string | null; effort: string | null }) => Promise<AssistantRequestItem>,
    private readonly readRequests?: (rootPath: string, projectId: string) => Promise<AssistantRequestItem[]>) {}
  readonly contexts = new AssistantContextStore();
  readonly bindings = new SessionBindingStore({ verifyRuntimeAuthority: async input => {
    const current = await readRuntimeBindingEvidence(input.rootPath);
    if (!current || current.binding.project_id !== input.projectId || current.binding.runtime_authority_id !== input.runtimeAuthorityId) {
      throw new Error('assistant_runtime_authority_changed');
    }
  } });
  readonly humanMessages = new ActiveHumanMessages();

  async admit(rootPath: string, projectId: string, threadId: string, agentId: typeof P3_ASSISTANT_ID | typeof P3_COORDINATOR_ID = P3_ASSISTANT_ID) {
    const key = `${rootPath}:${projectId}`;
    const prior = AssistantConversation.admissions.get(key) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(() => this.admitSerial(rootPath, projectId, threadId, agentId));
    AssistantConversation.admissions.set(key, next);
    try { await next; } finally { if (AssistantConversation.admissions.get(key) === next) AssistantConversation.admissions.delete(key); }
  }

  private async admitSerial(rootPath: string, projectId: string, threadId: string, agentId: typeof P3_ASSISTANT_ID | typeof P3_COORDINATOR_ID) {
    const evidence = await readRuntimeBindingEvidence(rootPath);
    if (!evidence || evidence.binding.project_id !== projectId) throw new Error('assistant_runtime_binding_missing');
    const current = await this.bindings.read(rootPath, projectId);
    if (current.status !== 'ready') throw new Error('assistant_session_state_unavailable');
    const existing = current.state.sessions.find(session => session.agent_id === agentId && session.ownership_status === 'owner');
    if (existing) {
      if (existing.thread_id !== threadId || existing.runtime_authority_id !== evidence.binding.runtime_authority_id) throw new Error('assistant_session_conflict');
      return;
    }
    const input = { rootPath, projectId, expectedRevision: current.state.revision,
      sessionId: `${agentId}-${createHash('sha256').update(threadId).digest('hex').slice(0, 24)}`,
      threadId, acceptedAt: new Date().toISOString(),
      runtimeAuthorityId: evidence.binding.runtime_authority_id,
      visibility: evidence.binding.mode === 'codex_hosted' ? 'codex_task' as const : 'desktop_only' as const, attachmentToolState: 'supported' as const };
    if (agentId === P3_COORDINATOR_ID) await this.bindings.upsertCoordinatorConversation({ ...input, agentId });
    else await this.bindings.upsertAssistantConversation({ ...input, agentId });
  }

  async prepare(input: { rootPath: string; projectId: string; messageId: string; text: string; requestedModel?: string | null; effort?: string | null }, fingerprint: string): Promise<PreparedConversation> {
    const receipt = await this.contexts.prepareTurn(input.rootPath, input.projectId, input.messageId, fingerprint);
    const intake = await requestIntake(input.rootPath, input.projectId);
    const read = async () => (await (this.readRequests?.(input.rootPath, input.projectId) ?? Promise.resolve(intake.list())))
      .map(({ conversation: _displayHistory, ...request }) => request);
    const onRequest = this.onRequest;
    const specialists = await readSpecialistRoster(input.rootPath, input.projectId, intake.snapshot());
    const recent = (await read()).slice(0, 20).map(({ id, revision, title, status, executionState, planning }) => ({
      id, revision, title, status, executionState, planningState: planning?.state,
    }));
    return {
      access: 'human-selected',
      messageSource: 'human',
      revision: receipt.revision,
      instructions: `${receipt.text}\n\nThis context replaces earlier role guidance, including instructions the user has cleared. Use targetFlow="coordinator:work" for entrusted execution and "coordinator:plan" for a plan. If executionMode is available, set it to execute or plan accordingly.\n\nA new outcome after completed work is a separate request even when the user wants the same specialist. Use the specialist roster and accepted work titles to resolve references to a previous owner. When the user designates an existing specialist, set targetFlow to "coordinator:work/<agentId>" or "coordinator:plan/<agentId>" using that exact roster ID. If the designation is ambiguous, ask only for the missing identity. Leave the flow unqualified when the user leaves the choice to the coordinator.\n\nShare settled design decisions and observed trial outcomes with the project decision tools. In older conversations without those tools, retain the settled outcome in the decisions field of a request draft. When the human asks to keep an idea in the project map, save it as a plan with status idea. Link subsequent progress and trials to the plan. Leave casual brainstorming in the conversation. Recording map entries starts no work.\n\nCurrent requests (brief; consult orquesta_request_list for detailed status):\n${JSON.stringify(recent)}\n\nREGISTERED SPECIALISTS AND THEIR RECENT ACCEPTED WORK (data):\n${JSON.stringify(specialists)}`,
      tools: [projectReadTool, directDecisionReadTool, directDecisionRecordTool, requestUpdateTool, { type: 'function', name: 'orquesta_request_list', description: 'Read saved request intake, including IDs and revisions. No execution is started.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] } }],
      bindTools: scope => {
        let expired = false;
        const source = this.humanMessages.bind(scope.threadId, scope.turnId, { messageId: input.messageId, text: input.text });
        return {
          async handle(request) {
            let response;
            try {
              if (expired) throw new Error('assistant_tool_turn_expired');
              let result: unknown;
              if (request.tool === projectReadTool.name) result = await readAssistantProject(input.rootPath, request.arguments);
              else if (request.tool === directDecisionReadTool.name) result = readDirectProjectDecisions(input.rootPath, input.projectId, request.arguments);
              else if (request.tool === directDecisionRecordTool.name) result = recordDirectProjectDecision(input.rootPath, {
                projectId: input.projectId, agentId: P3_ASSISTANT_ID, messageId: source.current().messageId, threadId: scope.threadId, turnId: scope.turnId,
              }, request.arguments);
              else if (request.tool === 'orquesta_request_list') result = await read();
              else if (request.tool === requestUpdateTool.name) {
                const update = request.arguments as AssistantRequestUpdate;
                const selected = typeof update?.targetFlow === 'string' ? requestedSpecialistId(update.targetFlow) : null;
                if (selected && !(await readSpecialistRoster(input.rootPath, input.projectId, intake.snapshot())).some(item => item.id === selected)) {
                  throw new Error('The selected specialist has no available owner in this project. Use an ID from the registered roster.');
                }
                result = intake.update(update, { kind: 'agent', ...source.current() });
              } else throw new Error('assistant_tool_not_allowed');
              if (request.tool === requestUpdateTool.name && onRequest) result = await onRequest({ ...input,
                request: result as AssistantRequestItem, requestedModel: input.requestedModel ?? null, effort: input.effort ?? null });
              response = { success: true, contentItems: [{ type: 'inputText' as const, text: JSON.stringify(result) }] };
            } catch (error) {
              response = { success: false, contentItems: [{ type: 'inputText' as const, text: error instanceof Error ? error.message : String(error) }] };
            }
            return { response, onResponseWriteFailure() {} };
          },
          async expire() { expired = true; source.close(); },
        };
      },
      applied: (threadId, turnId) => this.contexts.markApplied(input.rootPath, {
        revision: receipt.revision, userRevision: receipt.userRevision, messageId: input.messageId,
      }, threadId, turnId),
    };
  }
}

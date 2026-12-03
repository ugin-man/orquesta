import { assignmentProposalTool } from './assignment-proposal-tool';
import { isP3Specialist, P3_COORDINATOR_ID } from '../contracts/p3-assistant';
import { requestIntake } from './assistant-request-intake';
import { AssistantConversation } from './assistant-conversation';
import { projectReadTool, readAssistantProject } from './assistant-project-read';
import type { CoordinatorContextStore } from './coordinator-planning';
import { DispatchTerminalError, type DesktopCodexService, type DesktopRuntimeSendInput } from './desktop-codex-service';
import { directDecisionReadTool, directDecisionRecordTool, projectRecords, readDirectProjectDecisions, type ProjectMapRecord } from './direct-project-decisions';
import { decisionDeliveryId, decisionDeliveryReceipts, recordDecisionDelivery, type WorkAdjustment } from './decision-delivery-data';
import { MessageLedger } from './message-ledger-v2';
import { SessionBindingResolutionError, SessionBindingResolver } from './session-binding-resolver';
import { executionAttempts } from './returning-specialists';
import { readExecutionFinalResponse } from './specialist-execution';

type Runtime = Pick<DesktopCodexService, 'sendMessage' | 'readTurnStatus'>
  & Partial<Pick<DesktopCodexService, 'reconcileDispatch' | 'isThreadBusy' | 'listConversation'>>;
type DeliveryProgress = 'idle' | 'awaiting_evidence' | 'coordinator_busy';

const outputSchema = {
  type: 'object', additionalProperties: false, required: ['summary', 'adjustments'],
  properties: {
    summary: { type: 'string', minLength: 1, maxLength: 1000 },
    adjustments: { type: 'array', maxItems: 20, items: {
      type: 'object', additionalProperties: false, required: ['executionId', 'instructions'],
      properties: { executionId: { type: 'string' }, instructions: { type: 'string', minLength: 1, maxLength: 3000 } }
    } }
  }
};

async function activeWork(rootPath: string, projectId: string) {
  const { requests, planning, executions } = (await requestIntake(rootPath, projectId)).snapshot();
  return executions.intents.flatMap(execution => {
    const request = requests.find(item => item.id === execution.requestId);
    const facts = executions.facts[execution.id];
    const latest = executionAttempts(executions, execution).at(-1);
    if (request?.status !== 'confirmed' || request.executionMode !== 'execute' || request.revision !== execution.requestRevision
      || facts?.failure || facts?.cancelled || latest?.facts.review) return [];
    const step = planning.proposals[execution.intentId]?.steps.find(item => item.id === execution.stepId);
    return [{ id: execution.id, request: { id: request.id, title: request.title, scope: request.scope },
      step, agentId: facts?.registered?.agentId ?? null, taskId: facts?.registered?.taskId ?? null }];
  });
}

function resultFromResponse(text: string, eligible: Set<string>): { summary: string; adjustments: WorkAdjustment[] } {
  const result = JSON.parse(text) as { summary?: unknown; adjustments?: unknown };
  if (!result || typeof result.summary !== 'string' || !result.summary.trim() || result.summary.length > 1000
    || !Array.isArray(result.adjustments) || result.adjustments.length > 20) throw new Error('decision_delivery_response_invalid');
  const adjustments: WorkAdjustment[] = [];
  for (const adjustment of result.adjustments) {
    if (!adjustment || typeof adjustment.executionId !== 'string' || typeof adjustment.instructions !== 'string'
      || !adjustment.instructions.trim() || adjustment.instructions.length > 3000
      || adjustments.some(item => item.executionId === adjustment.executionId)) throw new Error('decision_delivery_adjustment_invalid');
    // An intervening withdrawal, completion or request revision removes the
    // adjustment target before any handler can use it.
    if (eligible.has(adjustment.executionId)) {
      adjustments.push({ executionId: adjustment.executionId, instructions: adjustment.instructions.trim() });
    }
  }
  return { summary: result.summary.trim(), adjustments };
}

export class SpecialistDecisionDelivery {
  private readonly ledger = new MessageLedger();
  private readonly sessions = new SessionBindingResolver();
  private readonly admission = new AssistantConversation();

  constructor(private readonly runtime: Runtime, private readonly contexts: CoordinatorContextStore,
    private readonly changed: () => Promise<unknown>) {}

  /** Prioritize notifications before the next assignment or review at a safe turn boundary. */
  async pump(rootPath: string, projectId: string): Promise<DeliveryProgress> {
    const received = new Set(decisionDeliveryReceipts(rootPath, projectId).map(item => item.decision_id));
    let progress: DeliveryProgress = 'idle';
    for (const decision of projectRecords(rootPath, projectId)) {
      if (decision.kind !== 'decision' || decision.project_id !== projectId || !isP3Specialist(decision.author?.agent_id ?? '')
        || decision.source?.speaker !== 'human' || typeof decision.coordinator_delivery?.quote !== 'string'
        || !decision.coordinator_delivery.quote.trim() || received.has(decision.id)) continue;
      const delivery = await this.advance(rootPath, projectId, decision);
      if (delivery === 'coordinator_busy') return delivery;
      if (delivery === 'awaiting_evidence') progress = delivery;
    }
    return progress;
  }

  private async advance(rootPath: string, projectId: string, decision: ProjectMapRecord): Promise<DeliveryProgress> {
    const messageId = decisionDeliveryId(decision.id);
    const read = () => this.ledger.read({ rootPath, messageId });
    let delivery = await read();
    if (delivery && (delivery.project_id !== projectId || delivery.target_agent_id !== P3_COORDINATOR_ID)) {
      throw new Error('decision_delivery_identity_mismatch');
    }
    if (delivery?.state === 'turn_starting') {
      await this.runtime.reconcileDispatch?.({
        rootPath, projectId, messageId, actionFingerprint: delivery.action_fingerprint
      }).catch(() => undefined);
      delivery = await read();
      // Preserve pending for an ambiguous provider outcome. Other work can
      // proceed, and recovered provider evidence can settle this later.
      if (delivery?.state === 'turn_starting') return 'awaiting_evidence';
    }
    if (delivery && ['dispatch_accepted', 'turn_started'].includes(delivery.state)) {
      if (!delivery.thread_id || !delivery.turn_id) return 'awaiting_evidence';
      const status = await this.runtime.readTurnStatus(delivery.thread_id, delivery.turn_id).catch(() => null);
      if (!['completed', 'failed', 'interrupted'].includes(status ?? '')) return 'coordinator_busy';
      await this.ledger.record({ rootPath, projectId, messageId, targetAgentId: P3_COORDINATOR_ID,
        actionFingerprint: delivery.action_fingerprint, correlationId: delivery.correlation_id,
        threadId: delivery.thread_id, turnId: delivery.turn_id,
        state: status === 'completed' ? 'completed' : 'failed',
        errorCode: status === 'completed' ? null : 'decision_delivery_turn_failed' });
      delivery = await read();
    }
    if (delivery?.state === 'completed' && delivery.thread_id && delivery.turn_id && this.runtime.listConversation) {
      const response = await readExecutionFinalResponse({ listConversation: this.runtime.listConversation.bind(this.runtime) }, delivery);
      if (response === undefined) return 'awaiting_evidence';
      const turn = { threadId: delivery.thread_id, turnId: delivery.turn_id };
      const eligible = new Set(decision.coordinator_delivery?.ongoing_work === true ? (await activeWork(rootPath, projectId)).map(item => item.id) : []);
      let result;
      try { result = resultFromResponse(response?.text ?? '', eligible); }
      catch {
        recordDecisionDelivery(rootPath, decision, { status: 'failed', summary: 'Coordinator response could not be applied.', adjustments: [] }, turn);
        await this.changed();
        return 'idle';
      }
      recordDecisionDelivery(rootPath, decision, { status: 'received', ...result }, turn);
      await this.changed();
      return 'idle';
    }
    if (delivery?.state === 'failed') {
      recordDecisionDelivery(rootPath, decision, { status: 'failed', summary: 'Coordinator delivery failed.', adjustments: [] });
      await this.changed();
      return 'idle';
    }
    if (delivery && !['queued', 'thread_ready'].includes(delivery.state)) return 'awaiting_evidence';

    let threadId: string | null = null;
    try { threadId = (await this.sessions.resolveDispatchSession(rootPath, projectId, P3_COORDINATOR_ID)).threadId; }
    catch (error) {
      if (!(error instanceof SessionBindingResolutionError) || error.code !== 'SESSION_BINDING_ACTIVE_OWNER_MISSING') throw error;
    }
    if (threadId && await this.runtime.isThreadBusy?.(threadId)) return 'coordinator_busy';
    await this.contexts.prepareProject(rootPath, projectId);
    const input: DesktopRuntimeSendInput = {
      rootPath, projectId, messageId, correlationId: messageId, targetAgentId: P3_COORDINATOR_ID,
      threadId, threadTitle: 'Orquesta coordinator', attachments: [], requestedModel: null, recommendedModel: null,
      sandbox: 'read-only', approvalPolicy: 'never', nativeAgentPolicy: 'disabled', attachmentToolState: 'supported',
      text: `A human asked to pass on this decision from a specialist consultation.\n${JSON.stringify(decision)}`,
      onThreadReady: owner => this.admission.admit(rootPath, projectId, owner, P3_COORDINATOR_ID),
      prepareConversation: async fingerprint => {
        const receipt = await this.contexts.prepareTurn(rootPath, projectId, messageId, fingerprint);
        const work = decision.coordinator_delivery?.ongoing_work === true ? await activeWork(rootPath, projectId) : [];
        return {
          revision: receipt.revision, outputSchema,
          instructions: `${receipt.text}\n\nHOST PHASE: Receive and assess the attributed decision. The exact human quote, record ID, source conversation and evidence are in the message. Respond in the human's language. Choose only existing active execution IDs listed below. Give a bounded adjustment only where the quote and the already entrusted scope authorize applying it to that work. Sharing a decision alone authorizes no implementation or additional work. Ask for clarification in your summary if scope is unclear. Never start, cancel or interrupt work. The host passes accepted adjustments into the existing assignment or review at its next safe boundary. Return an empty adjustments list when no work should change.\nACTIVE WORK (data):\n${JSON.stringify(work)}`,
          tools: [projectReadTool, directDecisionReadTool], additionalThreadTools: [assignmentProposalTool, directDecisionRecordTool],
          bindTools: () => {
            let expired = false;
            return {
              async handle(request) {
                try {
                  if (expired) throw new Error('decision_delivery_tools_expired');
                  let result;
                  if (request.tool === projectReadTool.name) result = await readAssistantProject(rootPath, request.arguments);
                  else if (request.tool === directDecisionReadTool.name) result = readDirectProjectDecisions(rootPath, projectId, request.arguments);
                  else throw new Error('decision_delivery_read_only');
                  return { response: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] }, onResponseWriteFailure() {} };
                } catch (error) {
                  return { response: { success: false, contentItems: [{ type: 'inputText', text: String(error) }] }, onResponseWriteFailure() {} };
                }
              },
              async expire() { expired = true; }
            };
          },
          applied: (owner, turn) => this.contexts.markApplied(rootPath, receipt, owner, turn)
        };
      }
    };
    try { await this.runtime.sendMessage(input); }
    catch (error) {
      if (error instanceof DispatchTerminalError && !await read()) {
        recordDecisionDelivery(rootPath, decision, { status: 'failed', summary: 'Coordinator delivery could not be started.', adjustments: [] });
        await this.changed();
        return 'idle';
      }
      // The durable receipt (or unresolved claim) decides the next poll.
      // Leave an unstarted delivery queued so the same ID can recover.
    }
    return 'coordinator_busy';
  }
}

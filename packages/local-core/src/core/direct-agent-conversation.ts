import { ActiveHumanMessages, directDecisionReadTool, directDecisionRecordTool, readDirectProjectDecisions, recordDirectProjectDecision } from './direct-project-decisions';
import type { ConversationRoleId, AssistantRequestItem } from '../contracts/p3-assistant';
import { isP3Specialist } from '../contracts/p3-assistant';
import type { PreparedConversation } from './desktop-codex-service';
import { assignmentProposalTool } from './assignment-proposal-tool';
import { CoordinatorContextStore } from './coordinator-planning';
import { specialistResultTool } from './specialist-execution';
import { specialistContexts } from './luca-specialist-provisioner';
import { projectReadTool, readAssistantProject } from './assistant-project-read';

/** A human may talk to any existing role. A conversation is not a new work admission. */
export async function prepareDirectAgentConversation(input: { rootPath: string; projectId: string; targetAgentId: ConversationRoleId;
  messageId: string; text: string }, fingerprint: string, requests: AssistantRequestItem[], humanMessages: ActiveHumanMessages, onDecisionQueued: () => void = () => {}): Promise<PreparedConversation> {
  const contexts = isP3Specialist(input.targetAgentId) ? specialistContexts(input.targetAgentId) : new CoordinatorContextStore();
  if (!await contexts.initialized(input.rootPath, input.projectId)) throw new Error('agent_context_not_initialized');
  const receipt = await contexts.prepareTurn(input.rootPath, input.projectId, input.messageId, fingerprint);
  const relatedWork = requests.flatMap(({ id, title, execution, executionState }) => {
    const steps = execution?.stepProgress?.steps.filter(step => step.agentId === input.targetAgentId)
      .map(step => ({ title: step.taskTitle, status: step.status }));
    if (isP3Specialist(input.targetAgentId) && execution?.registered?.agentId !== input.targetAgentId && !steps?.length) return [];
    return [{ id, title, executionState, ...(steps?.length ? { steps } : {}) }];
  }).slice(0, 20);
  return { revision: receipt.revision, access: 'human-selected', messageSource: 'human',
    instructions: [receipt.text,
      "You are speaking directly with the human. Discuss ideas, answer questions and carry out the edits they entrust using their selected access. Speak in their language.",
      "Share settled decisions and trials with an observed outcome using orquesta_direct_decision_record. When the user changes direction, look up the prior record and link its ID. When the human asks to keep a goal or idea in the map, save it as a plan even before files exist. Link trials and decisions to the plan, explain outcomes and reasons, and use adopts for a selected trial. Leave casual brainstorming in the conversation. Record a settled decision if the human explicitly asks to pass it to the coordinator or current work. The host will queue eligible decisions from the current human message and the record receipt shows whether forwarding was queued. Say it is queued until the coordinator receives it. Map records never start work.",
      "Related work (current status):", JSON.stringify(relatedWork),
    ].join('\n\n'),
    tools: [projectReadTool, directDecisionRecordTool, directDecisionReadTool],
    additionalThreadTools: [isP3Specialist(input.targetAgentId) ? specialistResultTool : assignmentProposalTool],
    bindTools: scope => {
      let expired = false;
      const source = humanMessages.bind(scope.threadId, scope.turnId, { messageId: input.messageId, text: input.text });
      return { async handle(request) {
        try {
          if (expired) throw new Error('Tool is not available in this conversation phase.');
          let result: unknown;
          if (request.tool === projectReadTool.name) result = await readAssistantProject(input.rootPath, request.arguments);
          else if (request.tool === directDecisionReadTool.name) result = readDirectProjectDecisions(input.rootPath, input.projectId, request.arguments);
          else if (request.tool === directDecisionRecordTool.name) {
            const human = source.current();
            const decision = recordDirectProjectDecision(input.rootPath, {
              projectId: input.projectId, agentId: input.targetAgentId, messageId: human.messageId,
              threadId: scope.threadId, turnId: scope.turnId, humanText: human.text,
            }, request.arguments);
            if (decision.coordinator_delivery) onDecisionQueued();
            result = decision;
          }
          else throw new Error('Tool is not available in this conversation phase.');
          return { response: { success: true, contentItems: [{ type: 'inputText' as const,
            text: JSON.stringify(result) }] }, onResponseWriteFailure() {} };
        } catch (error) { return { response: { success: false, contentItems: [{ type: 'inputText' as const, text: String(error) }] }, onResponseWriteFailure() {} }; }
      }, async expire() { expired = true; source.close(); } };
    }, applied: (threadId, turnId) => contexts.markApplied(input.rootPath, receipt, threadId, turnId) };
}

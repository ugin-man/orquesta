import { readFile } from 'node:fs/promises';
import executionKernel from '@orquesta/execution-kernel';
import type { PlacementTaskV3 } from '@orquesta/contracts';
import { isP3Specialist, type AssignmentPlanningIntent, type AssignmentProposal, type SpecialistExecutionIntent, type SpecialistRegistration } from '../contracts/p3-assistant';
import { RoleContextStore } from './assistant-context-store';
import type { DesktopCodexService, DesktopRuntimeSendInput } from './desktop-codex-service';
import type { MessageLedger } from './message-ledger-v2';
import { ProjectBootstrapPlacementService } from './project-bootstrap-placement-service';
import { SessionBindingResolver } from './session-binding-resolver';
import { SessionBindingStore } from './session-binding-store';
import { PlacementTaskPort } from './placement-task-port';
import { projectStorageFileBoundary } from './project-storage-layout';

export const SPECIALIST_ROLE = `You are a persistent specialist in an Orquesta project. Your specialty and initial references are supplied separately from the user's discussion and the coordinator's context.
Follow your USER_INSTRUCTIONS.md within the current assignment and host permissions. Read further project material when needed; initial references are not a reading allowlist. Keep useful domain knowledge in your MEMORY.md without copying entire histories.
In a direct conversation, explore ideas with the human, make requested changes within their chosen access, and share settled project decisions with the coordinator. The human can approach you at any stage.
Own the delegated outcome through investigation, implementation and relevant verification. Choose your own working steps and carry them through in this conversation. Return the result and relevant artifacts through orquesta_specialist_result, or explain the concrete decision or prerequisite you need to continue. Respect the user's authority over project access, external actions and unrelated work. Write user-facing results in the user's language.`;

export function specialistContexts(agentId: string, details: { title: string; specialty: string; contextRefs: string[]; skills: string[]; model: string; effort: string | null } | null = null) {
  if (!isP3Specialist(agentId)) throw new Error('specialist_identity_invalid');
  return new RoleContextStore(agentId, 'specialist', SPECIALIST_ROLE, ['d8ae2430339ff55fa474a8188dda46a938e7702e2ddefd0eaedfc7554eacfa64', 'e7a36c63aa3812753cb4bb3c6743b238543f7fad6112d60cc26b20d56708488c'], details
    ? `${details.specialty}\n\nInitial references (read as needed):\n${details.contextRefs.map(ref => `- ${ref}`).join('\n')}\n\nSelected skills: ${details.skills.join(', ') || 'none'}\n`
    : '', details ? { displayName: details.title, model: details.model, effort: details.effort, skills: details.skills } : {});
}

type Runtime = Pick<DesktopCodexService, 'sendMessage' | 'getRuntimeInfo' | 'getRoleCapabilities' | 'readTurnStatus' | 'listConversation'> & Partial<Pick<DesktopCodexService, 'reconcileDispatch'>>;

/** Luca's first implementation is a host command adapter, not another LLM
 * guessing state. OrganizationStore, TaskPort and SessionBinding own placement. */
export class LucaSpecialistProvisioner {
  constructor(private readonly runtime: Runtime, private readonly operationRoot: () => string, private readonly ledger: MessageLedger) {}

  async provision(rootPath: string, projectId: string, execution: SpecialistExecutionIntent,
    intent: AssignmentPlanningIntent, specialist: AssignmentProposal['specialists'][number], acceptanceCriteria: string[],
    purpose: string, startWork: (agentId: string, model: string, effort: string | null) => ReturnType<Runtime['sendMessage']>): Promise<SpecialistRegistration> {
    const existingProfile = specialist.existingAgentId ? await readSpecialistProfile(rootPath, specialist.existingAgentId) : null;
    const [catalog, capabilities] = await Promise.all([this.runtime.getRuntimeInfo({ probe: true }), this.runtime.getRoleCapabilities(rootPath)]);
    const model = catalog.models.find(item => item.id === (specialist.model ?? existingProfile?.model ?? intent.requestedModel)) ?? (!specialist.model && !intent.requestedModel ? catalog.models[0] : undefined);
    if (!model) throw new Error('The requested specialist model is unavailable.');
    const effort = specialist.effort ?? (existingProfile?.model === model.id ? existingProfile.effort : null) ?? model.defaultReasoningEffort ?? null;
    if (effort && !model.supportedReasoningEfforts.some(item => item.effort === effort)) throw new Error('The requested reasoning level is unavailable.');
    for (const name of specialist.requiredSkills) if (!capabilities.skills.some(skill => skill.name === name)) throw new Error(`Required skill is not enabled: ${name}`);
    for (const name of specialist.requiredTools) if (!capabilities.tools.includes(name)) throw new Error(`Required tool is not connected: ${name}`);
    const descriptor = { title: specialist.title, specialty: specialist.specialty, contextRefs: specialist.contextRefs,
      skills: specialist.requiredSkills, model: model.id, effort };
    let agentId: string, taskId: string, registrationMessageId: string | null = null;
    let startedWork = false;
    if (specialist.existingAgentId) {
      agentId = specialist.existingAgentId;
      const contexts = specialistContexts(agentId);
      if (!await contexts.initialized(rootPath, projectId)) throw new Error('The chosen specialist has no compatible context and owner binding.');
      await contexts.prepareProject(rootPath, projectId);
      const state = await new SessionBindingStore().read(rootPath, projectId);
      if (state.status !== 'ready') throw new Error('Specialist session authority is unavailable.');
      const binding = state.state.sessions.find(item => item.agent_id === agentId && item.ownership_status === 'owner' && item.binding_status === 'bound');
      if (!binding?.placement_intent_id) throw new Error('The chosen specialist has no accepted placement.');
      taskId = `work:${execution.id}`;
      const task = { task_id: taskId, task_kind: 'specialist_work' as const, placement_intent_id: binding.placement_intent_id,
        assigned_agent_id: agentId, owner_agent_id: agentId, role_id: 'p3-specialist', role_version: 1,
        purpose, acceptance_criteria: acceptanceCriteria, state: 'queued' as const,
        dependencies: [], blocked_by: [], result_summary: null, accepted_at: null, specialist_report_required: true,
        created_at: execution.createdAt, updated_at: execution.createdAt };
      await new PlacementTaskPort(rootPath).reconcilePlacementTasks({ projectId, placementIntentId: binding.placement_intent_id,
        tasks: [{ ...task, placement_fingerprint: executionKernel.taskFingerprint(task) } as PlacementTaskV3] });
    } else {
      const placementRuntime: Runtime = { ...this.runtime,
        readTurnStatus: this.runtime.readTurnStatus.bind(this.runtime), listConversation: this.runtime.listConversation.bind(this.runtime),
        getRuntimeInfo: this.runtime.getRuntimeInfo.bind(this.runtime), getRoleCapabilities: this.runtime.getRoleCapabilities.bind(this.runtime),
        sendMessage: async (input: DesktopRuntimeSendInput) => {
          if (!isP3Specialist(input.targetAgentId)) throw new Error('Luca placement received an unexpected role.');
          // Older releases could have started a readiness turn before persisting its binding.
          const placementId = input.messageId ?? input.correlationId;
          const legacy = await this.ledger.read({ rootPath, messageId: placementId });
          if (legacy) {
            if (legacy.target_agent_id !== input.targetAgentId || !this.runtime.reconcileDispatch) throw new Error('Cannot recover the previous specialist registration.');
            const receipt = await this.runtime.reconcileDispatch({ rootPath, projectId, messageId: placementId, actionFingerprint: legacy.action_fingerprint });
            registrationMessageId = placementId;
            return { ...receipt, attachmentToolState: input.attachmentToolState ?? 'supported' };
          }
          await specialistContexts(input.targetAgentId, descriptor).prepareProject(rootPath, projectId);
          const receipt = await startWork(input.targetAgentId, model.id, effort);
          startedWork = true;
          return receipt;
        } };
      const service = await ProjectBootstrapPlacementService.create({ productRoot: this.operationRoot(), projectRoot: rootPath, projectId, runtime: placementRuntime });
      const result = await service.placePersistentAgent({ sourceRef: execution.stepId ? { kind: 'task', id: execution.id } : { kind: 'user', id: intent.request.sourceMessageId },
        roleCatalog: [{ id: 'p3-specialist', version: 1, capabilities: ['project.read', 'project.write'] }],
        template: { purpose, capability_needs: ['project.read', 'project.write'], role_ref: { id: 'p3-specialist', version: 1 },
          scope_ref: { kind: 'project', id: projectId }, requested_count: 1, coordination_hint: 'supervised' } });
      if (result.status !== 'complete' || !Array.isArray(result.agent_ids) || result.agent_ids.length !== 1
        || !Array.isArray(result.task_ids) || result.task_ids.length !== 1) throw new Error(`Specialist registration did not complete: ${JSON.stringify(result)}`);
      agentId = String(result.agent_ids[0]); taskId = String(result.task_ids[0]);
    }
    const active = await new SessionBindingResolver().resolveDispatchSession(rootPath, projectId, agentId);
    if (!specialist.existingAgentId && !startedWork && !registrationMessageId && !await this.ledger.read({ rootPath, messageId: execution.id })) {
      const bindings = await new SessionBindingStore().read(rootPath, projectId);
      if (bindings.status === 'ready') registrationMessageId = bindings.state.sessions.find(item => item.agent_id === agentId && item.ownership_status === 'owner')?.provisioning_request_id ?? null;
    }
    const title = typeof existingProfile?.displayName === 'string' && existingProfile.displayName.trim()
      ? existingProfile.displayName : specialist.title;
    return { agentId, taskId, threadId: active.threadId, registrationMessageId, title,
      model: model.id, effort, skills: [...specialist.requiredSkills], tools: [...specialist.requiredTools] };
  }
}

export async function readSpecialistProfile(rootPath: string, agentId: string): Promise<{ displayName?: string; model?: string; effort?: string | null; skills?: string[] } | null> {
  if (!isP3Specialist(agentId)) return null;
  const file = await projectStorageFileBoundary(rootPath, `context/agents/${agentId}/profile.json`);
  if (!file.exists) return null;
  const profile = JSON.parse(await readFile(file.filePath, 'utf8'));
  return profile.agentId === agentId && profile.initialized === true ? profile : null;
}

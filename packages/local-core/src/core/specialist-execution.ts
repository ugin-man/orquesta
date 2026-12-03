import { adjustmentsForExecution, decisionDeliveryReceipts, decisionReviewId } from './decision-delivery-data';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { PlacementTaskV3 } from '@orquesta/contracts';
import { P3_COORDINATOR_ID, MAX_ASSIGNMENT_ARTIFACT_PREVIEW_BYTES, type AssignmentArtifactPreview, type AssignmentArtifactRef, type AssignmentPlanningIntent, type AssignmentProposal, type SpecialistExecutionIntent,
  type SpecialistExecutionFacts, type SpecialistExecutionView, type SpecialistResult, type SpecialistExecutionData } from '../contracts/p3-assistant';
import type { DesktopCodexService, PreparedConversation } from './desktop-codex-service';
import { assignmentDeliveryActivity, MessageLedger, type MessageDeliveryRecord } from './message-ledger-v2';
import { PlacementTaskPort } from './placement-task-port';
import { SessionBindingResolver } from './session-binding-resolver';
import { requestIntake, type Intake } from './assistant-request-intake';
import { assignmentProposalTool } from './assignment-proposal-tool';
import { projectReadTool, readAssistantProject } from './assistant-project-read';
import { directDecisionReadTool, directDecisionRecordTool, readDirectProjectDecisions } from './direct-project-decisions';
import { LucaSpecialistProvisioner, specialistContexts } from './luca-specialist-provisioner';
import type { RoleContextStore } from './assistant-context-store';
import { aggregateStepEvidence, type StepEvidence } from '../contracts/step-evidence';
import { selectSpecialistSteps } from './select-specialist-steps';
import { acceptedSpecialistWork, executionAttempts } from './returning-specialists';

const done = (record: MessageDeliveryRecord | null) => record?.state === 'completed' || record?.state === 'failed';
const text = (value: unknown, max = 6000): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0');
const resultSchema = { type: 'object', additionalProperties: false, required: ['summary', 'outcome', 'artifacts', 'checks'],
  properties: { summary: { type: 'string', maxLength: 6000 }, outcome: { type: 'string', enum: ['completed', 'blocked'] },
    artifacts: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 2048 } },
    checks: { type: 'array', maxItems: 16, items: { type: 'string', maxLength: 2000 } } } };
export const specialistResultTool = { type: 'function', name: 'orquesta_specialist_result',
  description: 'Return the result of this exact assignment to the coordinator. Use project-relative artifact paths. Describe only checks actually performed. Submission is not acceptance.', inputSchema: resultSchema };
const reviewSchema = { type: 'object', additionalProperties: false, required: ['accepted', 'summary'],
  properties: { accepted: { type: 'boolean' }, summary: { type: 'string', maxLength: 6000 } } };
const revisionReviewSchema = { ...reviewSchema, required: [...reviewSchema.required, 'revisionInstructions'],
  properties: { ...reviewSchema.properties, revisionInstructions: { type: ['string', 'null'], maxLength: 6000 } } };

export const executionWorkId = (id: string, attempt: number) => attempt === 0 ? id : `${id}-revision-${attempt}`;
const canRevise = (review: SpecialistExecutionFacts['review']) =>
  Boolean(review && !review.accepted && text(review.revisionInstructions));

type Runtime = Pick<DesktopCodexService, 'sendMessage' | 'getRuntimeInfo' | 'getRoleCapabilities' | 'readTurnStatus' | 'listConversation' | 'interruptTurn'> & Partial<Pick<DesktopCodexService, 'isThreadBusy' | 'observedTurnActivity'>>;

async function artifact(rootPath: string, relative: string, preview?: Buffer[]) {
  if (!text(relative, 2048) || path.isAbsolute(relative)) throw new Error('Result paths must be project-relative.');
  const root = await realpath(rootPath), target = await realpath(path.resolve(root, relative));
  const confined = path.relative(root, target);
  if (!confined || confined.startsWith('..') || path.isAbsolute(confined)
    || ['.orquesta', '.git'].includes(confined.split(path.sep)[0].toLowerCase())) throw new Error('Result artifact is outside the project work area.');
  // A submitted reference is canonical. If a component now points elsewhere,
  // the current file no longer represents that submitted path.
  if (preview && confined.split(path.sep).join('/') !== relative) throw new Error('The artifact path has changed.');
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const metadata = await handle.stat();
    const openedPath = await lstat(target);
    if (!metadata.isFile() || !openedPath.isFile() || openedPath.ino !== metadata.ino
      || openedPath.dev !== metadata.dev || await realpath(target) !== target) {
      throw new Error('Result artifact must be a stable file in the project.');
    }
    if (preview && metadata.size > MAX_ASSIGNMENT_ARTIFACT_PREVIEW_BYTES) throw new Error('The artifact is too large for a text preview.');
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      bytes += chunk.length;
      if (preview) {
        if (bytes > MAX_ASSIGNMENT_ARTIFACT_PREVIEW_BYTES) throw new Error('The artifact is too large for a text preview.');
        preview.push(chunk);
      }
    }
    const after = await handle.stat();
    const onDisk = await lstat(target);
    if (!onDisk.isFile() || onDisk.dev !== after.dev || onDisk.ino !== after.ino
      || metadata.size !== after.size || metadata.mtimeMs !== after.mtimeMs
      || metadata.ctimeMs !== after.ctimeMs || bytes !== after.size
      || await realpath(target) !== target) {
      throw new Error('Result artifact changed while it was being hashed.');
    }
    return { path: confined.split(path.sep).join('/'), sha256: hash.digest('hex'), bytes };
  } finally {
    await handle.close();
  }
}

/** Resolve a reported outcome by execution and attempt, even after the request is revised. */
export async function readAssignmentArtifact(rootPath: string, projectId: string, ref: AssignmentArtifactRef): Promise<AssignmentArtifactPreview> {
  const data = (await requestIntake(rootPath, projectId)).executions();
  const execution = data.intents.find(item => item.id === ref.executionId);
  const attempt = execution && executionAttempts(data, execution).find(item => item.number === ref.attempt);
  const expected = attempt?.facts.result?.artifacts.find(item => item.path === ref.path);
  if (!expected) throw new Error('The file is not a recorded artifact of this assignment.');
  const chunks: Buffer[] = [];
  let actual: Awaited<ReturnType<typeof artifact>>;
  try { actual = await artifact(rootPath, expected.path, chunks); }
  catch (error) {
    if (error instanceof Error && 'code' in error) throw new Error('The recorded artifact is unavailable.');
    throw error;
  }
  if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) throw new Error('The file has changed since submission.');
  let content: string;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { throw new Error('This artifact cannot be displayed as UTF-8 text.'); }
  if (content.includes('\0')) throw new Error('This artifact cannot be displayed as UTF-8 text.');
  return { path: expected.path, text: content };
}

type ProposalStep = AssignmentProposal['steps'][number];

function assignmentForStep(proposal: AssignmentProposal, step: ProposalStep, siblings: SpecialistExecutionIntent[], data: SpecialistExecutionData) {
  const person = proposal.specialists.find(person => person.id === step.specialistId)!;
  const priorAgent = siblings.filter(item => item.specialistId === person.id).map(item => data.facts[item.id]?.registered?.agentId).find(Boolean);
  const dependencies = siblings.filter(item => step.dependsOn.includes(item.stepId!)).flatMap(item => {
    const facts = executionAttempts(data, item).at(-1)?.facts;
    return facts?.review?.accepted && facts.result ? [{ stepId: item.stepId, summary: facts.review.summary, artifacts: facts.result.artifacts.map(file => file.path) }] : [];
  });
  return { summary: step.title, steps: [step], specialists: [{ ...person, existingAgentId: person.existingAgentId ?? priorAgent ?? null }],
    acceptanceCriteria: [step.description], openQuestions: proposal.openQuestions, dependencies };
}

export async function readExecutionFinalResponse(runtime: Pick<DesktopCodexService, 'listConversation'>, delivery: MessageDeliveryRecord) {
  if (delivery.state !== 'completed' || !delivery.thread_id || !delivery.turn_id) return null;
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const page = await runtime.listConversation({
      correlationId: `${delivery.correlation_id}-result-recovery`,
      threadId: delivery.thread_id,
      targetAgentId: delivery.target_agent_id,
      finalResponsesOnly: true,
      cursor,
      limit: 50
    }).catch(() => undefined);
    if (!page) return undefined;
    const response = page.items.filter(item => item.role === 'agent' && item.targetAgentId === delivery.target_agent_id
      && item.turnId === delivery.turn_id && item.text.trim()).at(-1);
    if (response) return response;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('Result conversation pagination repeated a cursor.');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return null;
}

/** PlacementTaskPort owns task state, MessageLedger provider delivery, and intake records acceptance and results. */
export class SpecialistExecution {
  private readonly ledger = new MessageLedger();
  private readonly luca: LucaSpecialistProvisioner;
  constructor(private readonly runtime: Runtime, operationRoot: () => string, private readonly coordinator: RoleContextStore) {
    this.luca = new LucaSpecialistProvisioner(runtime, operationRoot, this.ledger);
  }

  async view(rootPath: string, projectId: string, snapshot: ReturnType<Intake['snapshot']>, intentId: string,
    executionId: string | undefined, deliveryFor: (messageId: string) => Promise<MessageDeliveryRecord | null>): Promise<SpecialistExecutionView | null> {
    const data = snapshot.executions;
    const siblings = data.intents.filter(item => item.intentId === intentId);
    if (!siblings.length) return null;
    const single = executionId ? siblings.find(item => item.id === executionId) : siblings.find(item => !item.stepId);
    if (single) return this.viewOne(rootPath, projectId, data, single, deliveryFor);
    if (executionId) return null;
    const proposal = snapshot.planning.proposals[intentId];
    const request = snapshot.requests.find(item => item.id === siblings[0].requestId);
    const withdrawn = request?.status !== 'confirmed' || request.revision !== siblings[0].requestRevision;
    const byStep = new Map(await Promise.all(siblings.map(async execution => [execution.stepId, await this.viewOne(rootPath, projectId, data, execution, deliveryFor)] as const)));
    const steps = proposal.steps.map((step): StepEvidence => {
      const view = byStep.get(step.id), specialist = proposal.specialists.find(person => person.id === step.specialistId);
      const acceptedResult = view?.state === 'completed' ? view.result : undefined;
      return { stepId: step.id, specialistId: step.specialistId, specialistLabel: view?.registered?.title ?? specialist?.title, agentId: view?.registered?.agentId ?? specialist?.existingAgentId ?? undefined,
        taskId: view?.registered?.taskId, taskTitle: step.title, activity: view?.activity, activityOwner: view?.activityOwner, status: view?.state ?? (withdrawn ? 'cancelled' : 'queued'),
        result: view?.review?.summary ?? view?.failure?.error ?? view?.cancelled?.reason ?? view?.result?.summary,
        ...(acceptedResult ? { evidence: { artifacts: acceptedResult.artifacts, checks: acceptedResult.checks } } : {}) };
    });
    const progress = aggregateStepEvidence(steps), counts = progress.counts;
    const state: SpecialistExecutionView['state'] = counts.completed === progress.total ? 'completed'
      : progress.activeCount ? (counts.working || counts.preparing ? 'working' : counts.revising ? 'revising' : 'reviewing')
      : counts.unknown ? 'unknown' : counts.needs_revision ? 'needs_revision' : counts.failed ? 'failed'
      : counts.cancelled ? 'cancelled' : 'preparing';
    return { id: intentId, state, stepProgress: progress,
      ...(state === 'needs_revision' && [...byStep.values()].some(view => view.haltReason === 'user_input') ? { haltReason: 'user_input' as const } : {}) };
  }

  private async viewOne(rootPath: string, projectId: string, data: SpecialistExecutionData, execution: SpecialistExecutionIntent,
    deliveryFor = (messageId: string) => this.ledger.read({ rootPath, messageId })): Promise<SpecialistExecutionView> {
    const original = data.facts[execution.id] ?? {}, attempts = executionAttempts(data, execution), attempt = attempts.at(-1)!;
    const facts = { ...original, result: attempt.facts.result, review: attempt.facts.review };
    const decisions = decisionDeliveryReceipts(rootPath, projectId);
    const deliveries = await Promise.all(attempts.map(async item => {
      const id = executionWorkId(execution.id, item.number);
      return { work: await deliveryFor(id), review: await deliveryFor(decisionReviewId(id, adjustmentsForExecution(decisions, execution.id, item.factTimes.review))) };
    }));
    const { work, review } = deliveries.at(-1)!;
    const ambiguous = [work, review].some(record => record && !done(record) && !['queued', 'thread_ready', 'dispatch_accepted', 'turn_started'].includes(record.state));
    const tasks = new PlacementTaskPort(rootPath).read(projectId);
    const task = tasks.status === 'ready' ? tasks.state.tasks.find(item => item.task_id === facts.registered?.taskId) : undefined;
    const retry = canRevise(facts.review);
    const state: SpecialistExecutionView['state'] = facts.cancelled ? 'cancelled' : facts.failure ? 'failed'
      : facts.review ? facts.review.accepted ? task?.state === 'accepted' ? 'completed' : 'reviewing' : retry ? 'revising' : 'needs_revision'
      : ambiguous ? 'unknown' : facts.result || review ? 'reviewing' : attempt.number > 0 ? 'revising' : work ? 'working' : 'preparing';
    // A result waiting for review and a coordinator turn actually running
    // are separate observations, even though both belong to the review stage.
    const reviewing = state === 'reviewing' || (state === 'unknown' && Boolean(facts.result || review));
    const delivery = reviewing ? review : work;
    const owner = reviewing ? P3_COORDINATOR_ID : facts.registered?.agentId;
    const activity = delivery && (delivery.project_id !== projectId || delivery.target_agent_id !== owner)
      ? 'unconfirmed'
      : await assignmentDeliveryActivity(delivery, this.runtime.observedTurnActivity?.bind(this.runtime));
    return { id: execution.id, ...facts, state, activity, activityOwner: reviewing ? 'coordinator' : 'specialist', attempt: attempt.number,
      ...(state === 'needs_revision' ? { haltReason: facts.review
        && Object.prototype.hasOwnProperty.call(facts.review, 'revisionInstructions')
        && facts.review.revisionInstructions === null ? 'user_input' as const : 'legacy' as const } : {}),
      usage: { workTurns: deliveries.filter(item => item.work?.turn_id).length, reviewTurns: deliveries.filter(item => item.review?.turn_id).length,
        revisions: deliveries.slice(1).filter(item => item.work?.turn_id).length } };
  }

  private async current(rootPath: string, projectId: string, execution: SpecialistExecutionIntent, attempt?: number) {
    const intake = await requestIntake(rootPath, projectId), current = intake.list().find(item => item.id === execution.requestId);
    if (current?.revision !== execution.requestRevision || current.status !== 'confirmed' || current.executionMode !== 'execute') throw new Error('The assignment was changed or withdrawn.');
    if (attempt !== undefined && executionAttempts(intake.executions(), execution).at(-1)!.number !== attempt) throw new Error('This assignment attempt is no longer current.');
  }

  private async settled(rootPath: string, projectId: string, messageId: string, agentId: string) {
    const record = await this.ledger.read({ rootPath, messageId });
    if (!record) return null;
    if (record.project_id !== projectId || record.target_agent_id !== agentId) throw new Error('Execution delivery identity mismatch.');
    if (['queued', 'thread_ready'].includes(record.state)) {
      await this.ledger.record({ rootPath, projectId, messageId, targetAgentId: agentId,
        actionFingerprint: record.action_fingerprint, correlationId: record.correlation_id, threadId: record.thread_id, turnId: record.turn_id,
        state: 'failed', errorCode: 'specialist_pre_dispatch_interrupted' });
      return this.ledger.read({ rootPath, messageId });
    }
    if (!done(record) && record.thread_id && record.turn_id) {
      const status = await this.runtime.readTurnStatus(record.thread_id, record.turn_id).catch(() => null);
      if (['completed', 'failed', 'interrupted'].includes(status ?? '')) {
        await this.ledger.record({ rootPath, projectId, messageId, targetAgentId: agentId,
          actionFingerprint: record.action_fingerprint, correlationId: record.correlation_id, threadId: record.thread_id, turnId: record.turn_id,
          state: status === 'completed' ? 'completed' : 'failed', errorCode: status === 'completed' ? null : `specialist_${status}` });
        return this.ledger.read({ rootPath, messageId });
      }
    }
    return record;
  }

  private async taskState(rootPath: string, projectId: string, taskId: string, target: PlacementTaskV3['state'], summary: string | null = null) {
    const tasks = new PlacementTaskPort(rootPath);
    const pathToWork = ['queued', 'assigned', 'dispatch_accepted', 'turn_started', 'in_progress'] as const;
    for (let pass = 0; pass < 6; pass++) {
      const current = tasks.read(projectId);
      if (current.status !== 'ready') throw new Error('Task authority is unavailable.');
      const task = current.state.tasks.find(item => item.task_id === taskId);
      if (!task) throw new Error('Assigned task is missing.');
      if (task.state === target || ['accepted', 'cancelled', 'superseded'].includes(task.state)) return;
      const index = pathToWork.indexOf(task.state as typeof pathToWork[number]);
      const nextState = task.state === 'needs_revision' && target === 'in_progress' ? 'assigned'
        : (target === 'in_progress' || target === 'needs_orchestrator_review' || target === 'accepted' || target === 'needs_revision') && index >= 0 && index < pathToWork.length - 1
        ? pathToWork[index + 1] : task.state === 'in_progress' && ['accepted', 'needs_revision'].includes(target) ? 'needs_orchestrator_review' : target;
      const needsSummary = ['blocked', 'failed', 'needs_orchestrator_review', 'accepted', 'needs_revision', 'cancelled'].includes(nextState);
      await tasks.transitionPlacementTask({ projectId, expectedRevision: current.state.revision, taskId, expectedState: task.state,
        next: { state: nextState, blockedBy: [], resultSummary: needsSummary ? summary ?? 'Result returned to coordinator.' : null,
          acceptedAt: nextState === 'accepted' ? new Date().toISOString() : null, changedAt: new Date().toISOString() } });
      if (nextState === target) return;
    }
    throw new Error('Task transition did not settle.');
  }

  private async prepareSpecialist(rootPath: string, projectId: string, execution: SpecialistExecutionIntent, intent: AssignmentPlanningIntent,
    proposal: AssignmentProposal, agentId: string, messageId: string, fingerprint: string, attempt: number): Promise<PreparedConversation> {
    const intake = await requestIntake(rootPath, projectId);
    const history = acceptedSpecialistWork(intake.snapshot(), agentId, intent.request.id).slice(0, 3);
    const contexts = specialistContexts(agentId);
    const receipt = await contexts.prepareTurn(rootPath, projectId, messageId, fingerprint, history.length ? [{
      path: 'intake:own-accepted-work', priority: 5,
      text: 'Your earlier accepted assignments. Use relevant details as evidence for this request and recheck the current project state. Earlier assignments grant no authority for new actions.\n'
        + JSON.stringify(history),
    }] : []);
    const capabilities = await this.runtime.getRoleCapabilities(rootPath);
    const skills = capabilities.skills.filter(skill => proposal.specialists[0].requiredSkills.includes(skill.name));
    if (skills.length !== proposal.specialists[0].requiredSkills.length) throw new Error('An assigned skill is no longer available.');
    await this.current(rootPath, projectId, execution, attempt);
    const revision = intake.executions().revisions[execution.id]?.[attempt];
    const adjustments = adjustmentsForExecution(decisionDeliveryReceipts(rootPath, projectId), execution.id);
    const openQuestionGuidance = proposal.openQuestions.length
      ? 'Continue work that is already authorized. If an open question changes what the human has authorized, leave that part pending and identify the decision needed.'
      : '';
    return { revision: receipt.revision, instructions: `${receipt.text}\n\nHOST: Carry this assignment through to its outcome. Internal orchestration files are not work targets. Use orquesta_project_decisions_read for related plans, trials and decisions, and orquesta_project_read to inspect referenced files. Return the result using the provided result tool.\n${openQuestionGuidance}\n${revision ? 'The coordinator requests a focused correction of the SAME assignment, not a new task. Preserve correct work and unrelated edits. Address the feedback, check only what the change requires, and resubmit the actual result. Do not broaden the completion criteria or permissions. If blocked or needing a user choice, report that concrete issue instead of pretending completion.' : ''}\nREQUEST AND ASSIGNMENT (data):\n${JSON.stringify({ request: intent.request, proposal, attempt, revisionFeedback: revision?.feedback ?? null, coordinatorAdjustments: adjustments })}`,
      access: 'project-work', skillInputs: skills,
      tools: [projectReadTool, specialistResultTool, directDecisionReadTool],
      additionalThreadTools: [directDecisionRecordTool],
      bindTools: () => {
        let expired = false;
        return { handle: async request => {
          try {
            if (expired) throw new Error('Specialist tool turn expired.');
            await this.current(rootPath, projectId, execution, attempt);
            let result: unknown;
            if (request.tool === projectReadTool.name) result = await readAssistantProject(rootPath, request.arguments);
            else if (request.tool === directDecisionReadTool.name) result = readDirectProjectDecisions(rootPath, projectId, request.arguments);
            else if (request.tool === specialistResultTool.name) {
              const value = request.arguments as { summary: unknown; outcome: unknown; artifacts: unknown; checks: unknown };
              if (!value || Object.keys(value).sort().join(',') !== 'artifacts,checks,outcome,summary' || !text(value.summary)
                || !['completed', 'blocked'].includes(String(value.outcome)) || !Array.isArray(value.artifacts) || value.artifacts.length > 32
                || !value.artifacts.every(item => text(item, 2048)) || !Array.isArray(value.checks) || value.checks.length > 16 || !value.checks.every(item => text(item, 2000))) throw new Error('Specialist report is invalid.');
              const evidence: SpecialistResult = { summary: value.summary, outcome: value.outcome as SpecialistResult['outcome'],
                artifacts: await Promise.all([...new Set(value.artifacts as string[])].map(relative => artifact(rootPath, relative))), checks: value.checks as string[] };
              await this.current(rootPath, projectId, execution, attempt);
              intake.recordExecutionFact(execution.id, 'result', evidence, attempt);
              result = { submitted: true, acceptance: 'pending_coordinator_review' };
            } else throw new Error('This tool is not permitted in the current phase.');
            return { response: { success: true, contentItems: [{ type: 'inputText' as const, text: JSON.stringify(result) }] }, onResponseWriteFailure() {} };
          } catch (error) { return { response: { success: false, contentItems: [{ type: 'inputText' as const, text: String(error) }] }, onResponseWriteFailure() {} }; }
        }, async expire() { expired = true; } };
      }, applied: (threadId, turnId) => contexts.markApplied(rootPath, receipt, threadId, turnId) };
  }

  private async prepareReview(rootPath: string, projectId: string, execution: SpecialistExecutionIntent, intent: AssignmentPlanningIntent,
    proposal: AssignmentProposal, result: SpecialistResult, fingerprint: string, attempt: number, reviewId: string, adjustments: ReturnType<typeof adjustmentsForExecution>): Promise<PreparedConversation> {
    const receipt = await this.coordinator.prepareTurn(rootPath, projectId, reviewId, fingerprint);
    await this.current(rootPath, projectId, execution, attempt);
    const intake = await requestIntake(rootPath, projectId);
    const data = intake.executions();
    const revisions = data.revisions[execution.id] ?? {};
    let combined: { criteria: string[]; acceptedSteps: Array<{ step: string; summary: string; artifacts: string[] }> } | undefined;
    if (execution.stepId) {
      const full = intake.planning().proposals[intent.id];
      const acceptedSteps = data.intents.filter(item => item.intentId === intent.id && item.stepId !== execution.stepId).flatMap(item => {
        const facts = executionAttempts(data, item).at(-1)?.facts;
        return facts?.review?.accepted && facts.result ? [{ step: item.stepId!, summary: facts.review.summary, artifacts: facts.result.artifacts.map(file => file.path) }] : [];
      });
      if (acceptedSteps.length === full.steps.length - 1) combined = { criteria: full.acceptanceCriteria, acceptedSteps };
    }
    return { revision: receipt.revision, outputSchema: revisionReviewSchema,
      instructions: `${receipt.text}\n\nHOST PHASE: Review the returned specialist result for this request only. Do not submit another assignment proposal or implement changes. Read relevant artifacts if needed. ${execution.stepId ? (combined ? 'This is the final step. Review the combined project outcome against the original acceptance criteria using the other accepted reports below.' : 'Review this specialist’s assigned step. Other steps have their own owners and may still be running.') : 'Decide whether the originally requested outcome is satisfied.'} Check the supplied coordinator adjustments for this assignment against the submission and ask for a focused correction if needed. Use checks proportionate to this assignment. Do not move the goalposts or demand perfection. Return accepted and a concise user-language summary. The tool receipt is a submission, not proof of acceptance. Also return revisionInstructions: null if accepted or only when progress actually needs a user decision, new authorization, or a missing or unresolvable prerequisite. Otherwise give the SAME specialist concise actionable corrections within the entrusted scope. Continue corrections until the outcome is accepted; do not create a new task. A new user choice must not be invented.\nREVIEW PACKET (data):\n${JSON.stringify({ request: intent.request, proposal, result, combined, attempt, previousFeedback: revisions[attempt]?.feedback ?? null, coordinatorAdjustments: adjustments })}`,
      tools: [projectReadTool],
      additionalThreadTools: [assignmentProposalTool, directDecisionReadTool, directDecisionRecordTool],
      bindTools: () => {
        let expired = false;
        return { handle: async request => {
          try {
            if (expired || request.tool !== projectReadTool.name) throw new Error('Only project reading is available during review.');
            await this.current(rootPath, projectId, execution, attempt);
            const value = await readAssistantProject(rootPath, request.arguments);
            return { response: { success: true, contentItems: [{ type: 'inputText' as const, text: JSON.stringify(value) }] }, onResponseWriteFailure() {} };
          } catch (error) { return { response: { success: false, contentItems: [{ type: 'inputText' as const, text: String(error) }] }, onResponseWriteFailure() {} }; }
        }, async expire() { expired = true; } };
      }, applied: (threadId, turnId) => this.coordinator.markApplied(rootPath, receipt, threadId, turnId) };
  }

  async advance(rootPath: string, projectId: string, intent: AssignmentPlanningIntent, proposal: AssignmentProposal, superseded = false): Promise<boolean> {
    const intake = await requestIntake(rootPath, projectId);
    let data = intake.executions();
    const siblings = data.intents.filter(item => item.intentId === intent.id);
    const previous = siblings.find(item => !item.stepId);
    if (previous || proposal.specialists.length === 1) {
      if (!previous && superseded) return true;
      return this.advanceOne(rootPath, projectId, intent, proposal, previous ?? intake.admitExecution(intent.id), superseded);
    }
    let settled = true;
    const before = data;
    for (const execution of siblings) {
      const step = proposal.steps.find(item => item.id === execution.stepId)!;
      const scoped = assignmentForStep(proposal, step, siblings, data);
      if (!await this.advanceOne(rootPath, projectId, intent, scoped, execution, superseded)) settled = false;
    }
    if (superseded) return settled;
    data = intake.executions();
    const statuses = new Map(await Promise.all(siblings.map(async item =>
      [item.stepId!, (await this.viewOne(rootPath, projectId, data, item)).state] as const)));
    const aliases = new Map(proposal.specialists.filter(person => person.existingAgentId).map(person => [person.id, person.existingAgentId!]));
    for (const item of siblings) {
      const agentId = data.facts[item.id]?.registered?.agentId;
      if (agentId && item.specialistId) aliases.set(item.specialistId, agentId);
    }
    const { runnable } = selectSpecialistSteps(proposal.steps, statuses, aliases);
    for (const step of runnable) {
      const execution = intake.admitExecution(intent.id, step.id);
      const scoped = assignmentForStep(proposal, step, siblings, data);
      await this.advanceOne(rootPath, projectId, intent, scoped, execution, false);
    }
    if (!settled && !runnable.length && siblings.some(item => {
      const ended = (run: SpecialistExecutionData) => Boolean(executionAttempts(run, item).at(-1)?.facts.review || run.facts[item.id]?.failure || run.facts[item.id]?.cancelled);
      return !ended(before) && ended(data);
    })) return this.advance(rootPath, projectId, intent, proposal);
    return settled && runnable.length === 0;
  }

  private async advanceOne(rootPath: string, projectId: string, intent: AssignmentPlanningIntent, proposal: AssignmentProposal, execution: SpecialistExecutionIntent, superseded: boolean): Promise<boolean> {
    const intake = await requestIntake(rootPath, projectId);
    const data = intake.executions(), original = data.facts[execution.id] ?? {}, attempt = executionAttempts(data, execution).at(-1)!;
    const facts = { ...original, result: attempt.facts.result, review: attempt.facts.review };
    const decisions = decisionDeliveryReceipts(rootPath, projectId);
    const adjustments = adjustmentsForExecution(decisions, execution.id, attempt.factTimes.review);
    const workId = executionWorkId(execution.id, attempt.number);
    // A completed review keeps its original identity. New decisions can
    // invalidate an unsettled review without replaying its provider turn.
    const reviewId = decisionReviewId(workId, adjustments);
    if (superseded && !facts.review?.accepted) return this.cancel(rootPath, projectId, execution, facts, attempt.number, reviewId);
    if (facts.cancelled || facts.failure) return true;
    let awaitingWork = false;
    if (facts.registered) {
      const tasks = new PlacementTaskPort(rootPath).read(projectId);
      const task = tasks.status === 'ready' ? tasks.state.tasks.find(item => item.task_id === facts.registered!.taskId) : undefined;
      if (task && ['cancelled', 'superseded'].includes(task.state)) return this.cancel(rootPath, projectId, execution, facts, attempt.number, reviewId);
      if (!task || task.owner_agent_id !== facts.registered.agentId) {
        intake.recordExecutionFact(execution.id, 'failure', { phase: 'assignment', error: 'The original task or specialist ownership changed. Work was not re-dispatched.' });
        return true;
      }
      awaitingWork = ['queued', 'assigned', 'dispatch_accepted', 'turn_started'].includes(task.state);
    }
    if (facts.review && facts.registered) {
      await this.taskState(rootPath, projectId, facts.registered.taskId, facts.review.accepted ? 'accepted' : 'needs_revision', facts.review.summary);
      if (canRevise(facts.review)) {
        // Admission is durable and idempotent; it never creates a new task or
        // duplicates a correction when this pump is called again.
        intake.admitRevision(execution.id, attempt.number);
        return this.advanceOne(rootPath, projectId, intent, proposal, execution, superseded);
      }
      return true;
    }
    try {
      const sendWork = (agentId: string, threadId: string | null, model: string, effort: string | null) =>
        this.runtime.sendMessage({ correlationId: workId, messageId: workId, rootPath, projectId,
          targetAgentId: agentId, threadId, ...(threadId ? {} : { threadTitle: proposal.specialists[0].title }),
          attachments: [], requestedModel: model, recommendedModel: null, effort,
          text: `${attempt.number ? 'Correct the same assignment using the coordinator feedback, then resubmit the result.' : 'Carry out this entrusted assignment and return the actual result to the coordinator.'}\n${JSON.stringify({ request: intent.request, steps: proposal.steps, acceptanceCriteria: proposal.acceptanceCriteria, revisionFeedback: attempt.feedback })}`,
          prepareConversation: fingerprint => this.prepareSpecialist(rootPath, projectId, execution, intent, proposal, agentId, workId, fingerprint, attempt.number) });
      if (!facts.registered) {
        const purpose = execution.stepId ? `${proposal.specialists[0].title} · ${proposal.steps[0].title}` : intent.request.scope;
        const registered = await this.luca.provision(rootPath, projectId, execution, intent, proposal.specialists[0], proposal.acceptanceCriteria, purpose,
          (agentId, model, effort) => sendWork(agentId, null, model, effort));
        intake.recordExecutionFact(execution.id, 'registered', registered);
        return this.advanceOne(rootPath, projectId, intent, proposal, execution, superseded);
      }
      const registered = facts.registered;
      const work = await this.settled(rootPath, projectId, workId, registered.agentId);
      if (!work && attempt.number === 0 && registered.registrationMessageId) {
        const handshake = await this.settled(rootPath, projectId, registered.registrationMessageId, registered.agentId);
        if (!done(handshake)) return false;
        if (handshake!.state === 'failed') throw new Error('The specialist registration conversation failed.');
      }
      if (!work) {
        await this.current(rootPath, projectId, execution);
        const active = await new SessionBindingResolver().resolveDispatchSession(rootPath, projectId, registered.agentId, registered.threadId);
        if (await this.runtime.isThreadBusy?.(active.threadId)) return false;
        await sendWork(registered.agentId, active.threadId, registered.model, registered.effort);
        await this.taskState(rootPath, projectId, registered.taskId, 'in_progress');
        return false;
      }
      if (!done(work)) {
        if (awaitingWork) await this.taskState(rootPath, projectId, registered.taskId, 'in_progress');
        return false;
      }
      if (work!.state === 'failed') throw new Error(work!.error_code ?? 'The specialist stopped before returning a result.');
      let result = facts.result;
      if (!result) {
        const response = await readExecutionFinalResponse(this.runtime, work!);
        if (response === undefined) return false;
        if (!response) throw new Error('The specialist ended without submitting a result. Files already produced have been kept.');
        const answer = response.text.trim();
        result = {
          summary: answer.length > 6000 ? answer.slice(0, 2998) + '\n…\n' + answer.slice(-2998) : answer,
          outcome: 'reported', source: { threadId: work!.thread_id!, turnId: work!.turn_id!, itemId: response.id },
          artifacts: [], checks: []
        };
        await this.current(rootPath, projectId, execution, attempt.number);
        intake.recordExecutionFact(execution.id, 'result', result, attempt.number);
      }
      await this.taskState(rootPath, projectId, registered.taskId, 'needs_orchestrator_review', result.summary);
      const review = await this.settled(rootPath, projectId, reviewId, P3_COORDINATOR_ID);
      if (!review) {
        if (execution.stepId) {
          const current = intake.executions();
          for (const sibling of current.intents.filter(item => item.intentId === intent.id && item.id !== execution.id)) {
            const latest = executionAttempts(current, sibling).at(-1)!;
            if (latest.facts.review || current.facts[sibling.id]?.failure || current.facts[sibling.id]?.cancelled) continue;
            // Record the preceding review before preparing the next review of this request.
            const siblingReview = decisionReviewId(executionWorkId(sibling.id, latest.number),
              adjustmentsForExecution(decisions, sibling.id, latest.factTimes.review));
            if (await this.ledger.read({ rootPath, messageId: siblingReview })) return false;
          }
        }
        const owner = await new SessionBindingResolver().resolveDispatchSession(rootPath, projectId, P3_COORDINATOR_ID);
        if (await this.runtime.isThreadBusy?.(owner.threadId)) return false;
        await this.runtime.sendMessage({ correlationId: reviewId, messageId: reviewId, rootPath, projectId,
          targetAgentId: P3_COORDINATOR_ID, threadId: owner.threadId, attachments: [], requestedModel: intent.requestedModel, recommendedModel: null, effort: intent.effort,
          text: 'The specialist submission is ready for review. Inspect relevant file state, request concrete corrections, or accept it. Do not infer acceptance from delivery or rerun specialist tool side effects.',
          prepareConversation: fingerprint => this.prepareReview(rootPath, projectId, execution!, intent, proposal, result!, fingerprint, attempt.number, reviewId, adjustments) });
        return false;
      }
      if (!done(review)) return false;
      if (review!.state === 'failed') throw new Error('The coordinator review did not finish.');
      const response = await readExecutionFinalResponse(this.runtime, review!);
      if (response === undefined) return false;
      if (!response) throw new Error('The coordinator review result is missing.');
      const decision = JSON.parse(response.text);
      const keys = decision && Object.keys(decision).sort().join(',');
      if (!decision || (keys !== 'accepted,revisionInstructions,summary' && keys !== 'accepted,summary')
        || typeof decision.accepted !== 'boolean' || !text(decision.summary)
        || (Object.prototype.hasOwnProperty.call(decision, 'revisionInstructions') && decision.revisionInstructions !== null && !text(decision.revisionInstructions))
        || (decision.accepted && decision.revisionInstructions != null)) throw new Error('The coordinator review result is invalid.');
      if (decision.accepted && result.outcome === 'blocked') throw new Error('A blocked result cannot be accepted.');
      if (decision.accepted) for (const expected of result.artifacts) {
        if ((await artifact(rootPath, expected.path)).sha256 !== expected.sha256) throw new Error(`The artifact changed after submission: ${expected.path}`);
      }
      await this.current(rootPath, projectId, execution);
      intake.recordExecutionFact(execution.id, 'review', decision, attempt.number);
      await this.taskState(rootPath, projectId, registered.taskId, decision.accepted ? 'accepted' : 'needs_revision', decision.summary);
      return decision.accepted ? true : this.advanceOne(rootPath, projectId, intent, proposal, execution, superseded);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const registered = intake.executions().facts[execution.id]?.registered;
      const active = await Promise.all([workId, reviewId].map(messageId => this.ledger.read({ rootPath, messageId })));
      // An uncertain accepted provider call is never resent or called failed.
      if (active.some(record => record && !done(record) && !['queued', 'thread_ready'].includes(record.state))) return false;
      for (const record of active) if (record && ['queued', 'thread_ready'].includes(record.state)) {
        await this.ledger.record({ rootPath, projectId, messageId: record.message_id, targetAgentId: record.target_agent_id,
          actionFingerprint: record.action_fingerprint, correlationId: record.correlation_id, threadId: record.thread_id, turnId: record.turn_id,
          state: 'failed', errorCode: 'specialist_pre_dispatch_failed' });
      }
      if (registered) await this.taskState(rootPath, projectId, registered.taskId, 'failed', message).catch(() => {});
      intake.recordExecutionFact(execution.id, 'failure', { phase: registered ? `execution-attempt-${attempt.number}` : 'registration', error: message.slice(0, 6000) });
      return true;
    }
  }

  private async cancel(rootPath: string, projectId: string, execution: SpecialistExecutionIntent, facts: SpecialistExecutionFacts, attempt: number, reviewId: string) {
    if (facts.cancelled || facts.review?.accepted) return true;
    const workId = executionWorkId(execution.id, attempt);
    const workAgent = facts.registered?.agentId ?? (await this.ledger.read({ rootPath, messageId: workId }))?.target_agent_id;
    for (const [messageId, agentId] of [[reviewId, P3_COORDINATOR_ID], [workId, workAgent], [facts.registered?.registrationMessageId, facts.registered?.agentId]]) {
      if (!messageId || !agentId) continue;
      const record = await this.settled(rootPath, projectId, messageId, agentId);
      if (record && !done(record)) {
        if (record.thread_id && record.turn_id) await this.runtime.interruptTurn({ correlationId: `cancel-${messageId}`, threadId: record.thread_id, turnId: record.turn_id });
        return false;
      }
    }
    const reason = 'The request was changed or withdrawn. Any files already produced have been kept.';
    if (facts.registered) await this.taskState(rootPath, projectId, facts.registered.taskId, 'cancelled', reason);
    (await requestIntake(rootPath, projectId)).recordExecutionFact(execution.id, 'cancelled', { reason });
    return true;
  }
}

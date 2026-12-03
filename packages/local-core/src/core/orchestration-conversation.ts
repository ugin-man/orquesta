import type { AssignmentOutput, AssistantRequestItem, OrchestrationConversationItem, SpecialistExecutionView } from '../contracts/p3-assistant';
import type { Intake } from './assistant-request-intake';
import type { MessageDeliveryRecord } from './message-ledger-v2';
import { executionWorkId } from './specialist-execution';
import { executionAttempts } from './returning-specialists';

/** Rebuild conversation handoffs and results from the project journals. */
export async function orchestrationConversation(request: AssistantRequestItem, snapshot: ReturnType<Intake['snapshot']>,
  deliveryFor: (messageId: string) => Promise<MessageDeliveryRecord | null>,
  executionView: (intentId: string, executionId?: string) => Promise<SpecialistExecutionView | null>,
  reviewIdFor = (workId: string, _executionId: string, _reviewedAt?: string) => `${workId}-review`): Promise<OrchestrationConversationItem[]> {
  const { planning, executions } = snapshot;
  const messages: OrchestrationConversationItem[] = [];
  for (const intent of planning.intents.filter(item => item.request.id === request.id)) {
    const delivery = await deliveryFor(intent.id);
    if (delivery?.turn_id) messages.push({ id: `handoff:${intent.id}`, targetAgentId: 'p3-coordinator', senderAgentId: 'p3-assistant',
      senderLabel: 'Assistant', kind: 'handoff', createdAt: intent.createdAt, title: intent.request.title,
      text: [intent.request.scope, intent.request.decisions].filter(Boolean).join('\n\n'), threadId: delivery.thread_id, turnId: delivery.turn_id });
    const siblings = executions.intents.filter(item => item.intentId === intent.id);
    const proposal = planning.proposals[intent.id];
    const endTimes: string[] = [];
    const outputs = new Map<string, AssignmentOutput>();
    for (const execution of siblings) {
      const work = await executionView(intent.id, execution.id);
      if (!work) continue;
      const times = executions.factTimes?.[execution.id] ?? {};
      const attempts = executionAttempts(executions, execution);
      const steps = proposal?.steps.filter(step => !execution.stepId || step.id === execution.stepId) ?? [];
      const title = execution.stepId ? steps[0]?.title ?? intent.request.title : intent.request.title;
      for (const attempt of attempts) {
        const id = executionWorkId(execution.id, attempt.number);
        const [workDelivery, reviewDelivery] = await Promise.all([
          deliveryFor(id), deliveryFor(reviewIdFor(id, execution.id, attempt.factTimes.review)),
        ]);
        if (work.registered && workDelivery?.turn_id) messages.push({ id: `handoff:${id}`, targetAgentId: work.registered.agentId,
          senderAgentId: 'p3-coordinator', senderLabel: 'Coordinator', kind: 'handoff', createdAt: attempt.number ? attempt.createdAt : times.registered ?? execution.createdAt,
          title, text: attempt.feedback ?? [intent.request.scope, ...steps.map(step => step.description)].join('\n\n'),
          threadId: workDelivery.thread_id, turnId: workDelivery.turn_id });
        if (attempt.facts.result && work.registered && reviewDelivery?.turn_id) messages.push({ id: `handoff:${id}:review`, targetAgentId: 'p3-coordinator',
          senderAgentId: work.registered.agentId, senderLabel: work.registered.title, kind: 'handoff', createdAt: attempt.factTimes.result ?? attempt.createdAt,
          title, text: attempt.facts.result.summary, threadId: reviewDelivery.thread_id, turnId: reviewDelivery.turn_id, review: attempt.facts.review });
      }
      const end = times.cancelled ?? times.failure ?? attempts.at(-1)?.factTimes.review;
      if (!end || !['completed', 'needs_revision', 'failed', 'cancelled'].includes(work.state)) continue;
      endTimes.push(end);
      const output = work.result && work.registered ? {
        executionId: execution.id, attempt: work.attempt ?? 0, title,
        agentId: work.registered.agentId, agentLabel: work.registered.title,
        accepted: work.state === 'completed', artifacts: work.result.artifacts, checks: work.result.checks,
      } : null;
      if (execution.stepId) {
        if (output) outputs.set(execution.stepId, output);
        continue;
      }
      const reviewed = work.review && !work.failure && !work.cancelled;
      const delivery = await deliveryFor(reviewIdFor(executionWorkId(execution.id, work.attempt ?? 0), execution.id, attempts.at(-1)?.factTimes.review));
      messages.push({ id: `result:${execution.id}`, targetAgentId: 'p3-assistant', senderAgentId: reviewed ? 'p3-coordinator' : 'system',
        senderLabel: reviewed ? 'Coordinator' : 'Orquesta', kind: 'result', createdAt: end, title: intent.request.title,
        requestRevision: intent.request.revision, outputs: output ? [output] : [],
        text: work.cancelled?.reason ?? work.failure?.error ?? work.review?.summary ?? '', threadId: delivery?.thread_id ?? null, turnId: delivery?.turn_id ?? null, work });
    }
    if (!endTimes.length || !siblings.some(item => item.stepId)) continue;
    const group = await executionView(intent.id);
    if (!group?.stepProgress || !['completed', 'needs_revision', 'failed', 'cancelled'].includes(group.state)) continue;
    const reviewed = group.state === 'completed' || group.state === 'needs_revision';
    const text = group.stepProgress.steps.filter(step => step.result).map(step => `${step.taskTitle} — ${step.result}`).join('\n');
    messages.push({ id: `result:${intent.id}`, targetAgentId: 'p3-assistant', senderAgentId: reviewed ? 'p3-coordinator' : 'system',
      senderLabel: reviewed ? 'Coordinator' : 'Orquesta', kind: 'result', createdAt: endTimes.sort().at(-1)!, title: intent.request.title,
      text, threadId: null, turnId: null, work: group, requestRevision: intent.request.revision,
      outputs: (proposal?.steps ?? []).flatMap(step => outputs.get(step.id) ?? []) });
  }
  return messages;
}

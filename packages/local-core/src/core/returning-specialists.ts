import { isP3Specialist, type SpecialistExecutionData, type SpecialistExecutionIntent } from '../contracts/p3-assistant';
import type { Intake } from './assistant-request-intake';
import { readSpecialistProfile, specialistContexts } from './luca-specialist-provisioner';
import { SessionBindingResolver } from './session-binding-resolver';

type RequestSnapshot = ReturnType<Intake['snapshot']>;

export function requestedSpecialistId(targetFlow: string): string | null {
  const id = /^coordinator:(?:work|plan)\/([^/]+)$/u.exec(targetFlow)?.[1];
  return id && isP3Specialist(id) ? id : null;
}

export function executionAttempts(data: SpecialistExecutionData, execution: SpecialistExecutionIntent) {
  return [{ number: 0, createdAt: execution.createdAt, feedback: null as string | null,
    facts: data.facts[execution.id] ?? {}, factTimes: data.factTimes[execution.id] ?? {} },
    ...Object.values(data.revisions?.[execution.id] ?? {}).sort((a, b) => a.number - b.number)];
}

export function acceptedSpecialistWork(snapshot: RequestSnapshot, agentId?: string, excludeRequestId?: string) {
  const { executions, planning } = snapshot;
  const requests = new Map(planning.intents.map(intent => [intent.id, intent.request]));
  return executions.intents.flatMap(execution => {
    const registered = executions.facts[execution.id]?.registered;
    if (!registered || (agentId && registered.agentId !== agentId) || execution.requestId === excludeRequestId) return [];
    const request = requests.get(execution.intentId);
    const final = executionAttempts(executions, execution).at(-1);
    if (!request || final?.facts.review?.accepted !== true || !final.facts.result) return [];
    const result = final.facts.result;
    const step = execution.stepId && planning.proposals[execution.intentId]?.steps.find(item => item.id === execution.stepId);
    return [{
      agentId: registered.agentId, requestId: request.id, title: request.title.slice(0, 256),
      ...(step && { step: step.title.slice(0, 256) }),
      acceptedAt: final.factTimes.review ?? execution.createdAt,
      summary: result.summary.slice(0, 1200), review: final.facts.review.summary.slice(0, 1200),
      artifacts: result.artifacts.slice(0, 6).map(({ path }) => path),
    }];
  }).sort((a, b) => b.acceptedAt.localeCompare(a.acceptedAt));
}

/** The roster uses admitted owners and accepted work titles. Each specialist's
 * editable instructions and memory stay in their own context pack. */
export async function readSpecialistRoster(rootPath: string, projectId: string, snapshot: RequestSnapshot) {
  const ids = await new SessionBindingResolver().listDispatchSpecialists(rootPath, projectId);
  const workByAgent = new Map<string, Array<{ requestId: string; title: string; step?: string; acceptedAt: string }>>();
  for (const { agentId, requestId, title, step, acceptedAt } of acceptedSpecialistWork(snapshot)) {
    const entries = workByAgent.get(agentId) ?? [];
    if (entries.length >= 3 || entries.some(entry => entry.requestId === requestId)) continue;
    entries.push({ requestId, title, ...(step && { step }), acceptedAt });
    workByAgent.set(agentId, entries);
  }
  const candidates = await Promise.allSettled(ids.map(async id => {
    const contexts = specialistContexts(id);
    if (!await contexts.initialized(rootPath, projectId)) return null;
    const [profile, role] = await Promise.all([readSpecialistProfile(rootPath, id), contexts.readSpecialty(rootPath)]);
    const specialty = role?.split('\n\nInitial references (read as needed):')[0].trim().slice(0, 1200);
    const title = typeof profile?.displayName === 'string' ? profile.displayName.trim().slice(0, 256) : '';
    return {
      id, title: title || id, specialty: specialty ?? '',
      recentAcceptedWork: workByAgent.get(id) ?? [],
    };
  }));
  return candidates.flatMap(candidate => candidate.status === 'fulfilled' && candidate.value ? [candidate.value] : []);
}

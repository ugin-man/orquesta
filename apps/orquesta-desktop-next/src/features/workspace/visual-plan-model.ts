import type { AssistantRequestItem, ProjectActivityEntry, TaskSummary } from '../../domain/models';

export const lanes = ['plan', 'trial', 'decision', 'progress'] as const;
export type PlanLane = typeof lanes[number];
type Step = NonNullable<NonNullable<AssistantRequestItem['execution']>['stepProgress']>['steps'][number];

type PlanNodeBase = { id: string; title: string; lane: PlanLane; status: string | null };
export type PlanNode = PlanNodeBase & (
  | { kind: 'record'; record: ProjectActivityEntry }
  | { kind: 'request'; request: AssistantRequestItem }
  | { kind: 'step'; request: AssistantRequestItem; description?: string; evidence?: Step }
  | { kind: 'task'; task: TaskSummary; request?: AssistantRequestItem }
);
export type PlanEdge = { from: string; to: string; kind: 'related' | 'adopts' | 'supersedes' | 'contains' | 'requires' };
export const recordNodeId = (id: string) => JSON.stringify(['record', id]);

export function buildVisualPlan(activities: readonly ProjectActivityEntry[], requests: readonly AssistantRequestItem[], tasks: readonly TaskSummary[]) {
  const nodes = new Map<string, PlanNode>();
  const edges: PlanEdge[] = [];
  const representedTasks = new Set<string>();

  for (const record of activities) {
    const id = recordNodeId(record.id);
    const status = record.planStatus === 'verified' && !record.evidenceRefs.length && !record.links.length
      ? 'missing_evidence' : record.planStatus;
    const lane = record.kind === 'trial' ? 'trial' : record.kind === 'decision' ? 'decision'
      : status && status !== 'idea' ? 'progress' : 'plan';
    nodes.set(id, { id, title: record.title, kind: 'record', lane, status, record });
  }

  const relatedPairs = new Set<string>();
  for (const record of activities) {
    const to = recordNodeId(record.id);
    for (const [kind, refs] of [
      ['related', record.related ?? []], ['adopts', record.adopts ?? []], ['supersedes', record.supersedes],
    ] as const) {
      for (const ref of new Set(refs)) {
        const from = recordNodeId(ref);
        if (from === to || !nodes.has(from)) continue;
        if (kind === 'related') {
          const pair = JSON.stringify([from, to].sort());
          if (relatedPairs.has(pair)) continue;
          relatedPairs.add(pair);
        }
        edges.push({ from, to, kind });
      }
    }
  }

  const tasksById = new Map(tasks.map(task => [task.id, task]));
  for (const request of requests) {
    if (request.status === 'withdrawn') continue;
    const id = JSON.stringify(['request', request.id]);
    const planning = request.planning?.requestRevision === request.revision ? request.planning : null;
    const work = request.execution;
    const steps = work?.stepProgress?.steps ?? [];
    const proposalSteps = planning?.proposal?.steps ?? [];
    const stepId = (key: string) => JSON.stringify(['step', request.id, key]);
    const status = request.status === 'draft' ? 'draft' : work?.state ?? (planning?.state === 'ready' ? 'proposal' : planning?.state ?? 'request_received');
    nodes.set(id, { id, title: request.title, lane: 'plan', status, kind: 'request', request });
    const actualSteps = new Map(steps.map(step => [step.stepId, step]));
    for (const step of proposalSteps) {
      const key = stepId(step.id);
      const evidence = actualSteps.get(step.id);
      if (evidence?.taskId) representedTasks.add(evidence.taskId);
      nodes.set(key, { id: key, title: evidence?.taskTitle ?? step.title, kind: 'step', request,
        lane: 'progress', status: evidence?.status ?? 'proposed_step', description: step.description, evidence });
      edges.push({ from: id, to: key, kind: 'contains' });
      for (const prerequisite of new Set(step.dependsOn)) {
        if (prerequisite !== step.id) edges.push({ from: stepId(prerequisite), to: key, kind: 'requires' });
      }
    }
    for (const evidence of steps) {
      const key = stepId(evidence.stepId);
      if (nodes.has(key)) continue;
      if (evidence.taskId) representedTasks.add(evidence.taskId);
      nodes.set(key, { id: key, title: evidence.taskTitle, kind: 'step', request, lane: 'progress', status: evidence.status, evidence });
      edges.push({ from: id, to: key, kind: 'contains' });
    }
    const registration = work?.registered;
    if (registration && !steps.length) {
      const task = tasksById.get(registration.taskId);
      if (!task) continue;
      representedTasks.add(task.id);
      const key = JSON.stringify(['request-task', request.id, task.id]);
      nodes.set(key, { id: key, title: task.title, kind: 'task', lane: 'progress', status: task.state, task, request });
      edges.push({ from: id, to: key, kind: 'contains' });
    }
  }

  for (const task of tasks) {
    if (representedTasks.has(task.id)) continue;
    const id = JSON.stringify(['task', task.id]);
    nodes.set(id, { id, title: task.title, kind: 'task', lane: 'progress', status: task.state, task });
  }

  const neighbors = new Map<string, PlanEdge[]>();
  const superseded = new Set<string>();
  for (const edge of edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    if (edge.kind === 'supersedes') superseded.add(edge.from);
    for (const key of [edge.from, edge.to]) {
      const list = neighbors.get(key) ?? [];
      list.push(edge);
      neighbors.set(key, list);
    }
  }
  const defaultId = [...nodes.values()].find(node => node.lane === 'plan' && neighbors.has(node.id))?.id
    ?? [...nodes.values()].find(node => neighbors.has(node.id))?.id
    ?? nodes.keys().next().value;
  return { nodes, neighbors, superseded, defaultId };
}
export type VisualPlan = ReturnType<typeof buildVisualPlan>;

export function planNeighborhood(plan: VisualPlan, center: string, limit: number) {
  // Breadth first keeps the closest recorded relationships in view. Nodes
  // are visited once even when related records point back to each other.
  const visited = new Set([center]);
  const queue = [center];
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index];
    for (const edge of plan.neighbors.get(id) ?? []) {
      const next = edge.to === id ? edge.from : edge.to;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  const visible = new Set(queue.slice(0, limit));
  const nodes = [...visible].flatMap(id => plan.nodes.get(id) ?? []);
  const edges = nodes.flatMap(node => (plan.neighbors.get(node.id) ?? [])
    .filter(edge => edge.from === node.id && visible.has(edge.to)));
  return { nodes, edges, total: queue.length };
}

import { expect, test } from 'vitest';
import type { AssistantRequestItem, ProjectActivityEntry } from '../src/domain/models';
import { buildVisualPlan, planNeighborhood, recordNodeId } from '../src/features/workspace/visual-plan-model';

const record = (row: Partial<ProjectActivityEntry> & Pick<ProjectActivityEntry, 'id' | 'kind'>): ProjectActivityEntry =>
  ({ title: row.id, source: null, actor: null, planStatus: null, supersedes: [], links: [], evidenceRefs: [], ...row });

test('shows recorded branches and revisions, preserving unconnected ideas and ignoring dangling edges', () => {
  const plan = buildVisualPlan([
    record({ id: 'aim', kind: 'plan', planStatus: 'idea' }),
    record({ id: 'flat', kind: 'trial', related: ['aim', 'missing'] }),
    record({ id: 'depth', kind: 'trial', related: ['aim'] }),
    record({ id: 'adopt', kind: 'decision', adopts: ['depth'], supersedes: ['flat'], related: ['aim'] }),
    record({ id: 'verified', kind: 'plan', planStatus: 'verified', evidenceRefs: ['check.md'], related: ['adopt'], supersedes: ['aim'] }),
    record({ id: 'unverified', kind: 'plan', planStatus: 'verified' }),
  ], [], []);
  const cluster = planNeighborhood(plan, recordNodeId('aim'), 24);
  expect(cluster.nodes.map(node => node.title)).toEqual(['aim', 'flat', 'depth', 'adopt', 'verified']);
  expect(cluster.edges).toContainEqual({ from: recordNodeId('depth'), to: recordNodeId('adopt'), kind: 'adopts' });
  expect(cluster.edges).toContainEqual({ from: recordNodeId('flat'), to: recordNodeId('adopt'), kind: 'supersedes' });
  expect(plan.superseded.has(recordNodeId('flat'))).toBe(true);
  expect(plan.nodes.get(recordNodeId('unverified'))?.status).toBe('missing_evidence');
  expect(planNeighborhood(plan, recordNodeId('aim'), 2)).toMatchObject({ total: 5, nodes: [cluster.nodes[0], cluster.nodes[1]] });
});

test('keeps step proposals separate from actual outcomes and uses explicit task identities', () => {
  const request: AssistantRequestItem = {
    id: 'request', revision: 1, status: 'confirmed', title: 'Improve the layout', scope: '', decisions: '', openQuestions: '', targetFlow: '',
    sourceMessageId: 'message', authorizationQuote: null, updatedAt: '', executionState: 'working',
    planning: { intentId: 'intent', requestRevision: 1, state: 'ready', coordinatorAgentId: 'p3-coordinator',
      threadId: null, turnId: null, error: null, proposal: { summary: '', specialists: [], acceptanceCriteria: [], openQuestions: [],
        steps: [
          { id: 'a', title: 'First step', specialistId: 'specialist', description: '', dependsOn: [] },
          { id: 'b', title: 'Second step', specialistId: 'specialist', description: '', dependsOn: ['a'] },
        ] } },
    execution: { id: 'execution', state: 'working', stepProgress: { total: 2, activeCount: 0, overallStatus: 'mixed',
      counts: { queued: 0, preparing: 0, working: 0, revising: 0, reviewing: 0, completed: 1, needs_revision: 0, failed: 0, unknown: 0, cancelled: 0 },
      steps: [{ stepId: 'a', taskTitle: 'First step', specialistId: 'specialist', taskId: 'registered-task', status: 'completed' }] } },
  };
  const task = {
    id: 'registered-task', title: 'First step', state: 'accepted' as const, ownerAgentId: null, assignedByAgentId: null,
    recommendedModel: null, requestedModel: null, actualModel: null, progressSummary: null, progressPercent: null, updatedAt: null,
  };
  const plan = buildVisualPlan([], [request], [task, { ...task, id: 'unrelated' }]);
  const cluster = planNeighborhood(plan, plan.defaultId!, 24);
  expect(cluster.nodes.map(node => node.status)).toEqual(['working', 'completed', 'proposed_step']);
  expect(cluster.edges.map(edge => edge.kind)).toEqual(['contains', 'contains', 'requires']);
  expect([...plan.nodes.values()].filter(node => node.kind === 'task')).toMatchObject([{ task: { id: 'unrelated' } }]);
  const staleProposal = buildVisualPlan([], [{ ...request, revision: 2, execution: null }], []);
  expect([...staleProposal.nodes.values()].map(node => node.status)).toEqual(['request_received']);
});

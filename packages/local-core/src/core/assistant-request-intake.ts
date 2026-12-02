import business from '@orquesta/business-orchestrator';
import { canonicalProjectRoot, ensureProjectStorageDirectory } from './project-storage-layout';
import type { AssistantRequestItem, AssistantRequestUpdate, AssignmentPlanningIntent, AssignmentProposal, SpecialistExecutionIntent, SpecialistExecutionFacts } from '../contracts/p3-assistant';

export interface Intake {
  snapshot(): { requests: AssistantRequestItem[]; planning: ReturnType<Intake['planning']>; executions: ReturnType<Intake['executions']> };
  list(): AssistantRequestItem[];
  update(input: AssistantRequestUpdate, source: { kind: 'agent' | 'user'; messageId: string; text: string }): AssistantRequestItem;
  planning(): { intents: AssignmentPlanningIntent[]; proposals: Record<string, AssignmentProposal> };
  requestPlanning(input: { requestId: string; expectedRevision: number; requestedModel?: string | null; effort?: string | null; attempt?: number }): AssignmentPlanningIntent;
  saveProposal(intentId: string, proposal: unknown): AssignmentProposal;
  executions(): import('../contracts/p3-assistant').SpecialistExecutionData;
  admitExecution(intentId: string, stepId?: string): SpecialistExecutionIntent;
  admitRevision(executionId: string, afterAttempt: number): import('../contracts/p3-assistant').SpecialistRevision;
  recordExecutionFact<K extends keyof SpecialistExecutionFacts>(executionId: string, kind: K, value: NonNullable<SpecialistExecutionFacts[K]>, attempt?: number): NonNullable<SpecialistExecutionFacts[K]>;
}
export async function requestIntake(rootPath: string, projectId: string): Promise<Intake> {
  const root = await canonicalProjectRoot(rootPath);
  // A pre-WorkOrder business aggregate, not a second task/execution ledger.
  // Its journal uses EventStore's existing locking, CAS and crash recovery.
  const stateRoot = await ensureProjectStorageDirectory(root, 'v4/request-intake');
  return (business as { createRequestIntake(input: unknown): Intake }).createRequestIntake({ stateRoot, projectId });
}

export const requestUpdateTool = {
  type: 'function',
  name: 'orquesta_request_update',
  description: 'Retain a request draft, entrusted work, change, or withdrawal. For confirmed requests, executionMode=execute entrusts the bounded work to the coordinator and specialist; executionMode=plan requests a proposal only. Never use execute when the user asked only to discuss, inspect, or plan. Drafts start nothing. Use the existing ID and revision for changes, and a new operationId per logical change. Quote the exact current user authorization. Withdrawing stops that work, not other conversations.',
  inputSchema: { type: 'object', additionalProperties: false,
    required: ['operationId', 'requestId', 'expectedRevision', 'status', 'title', 'scope', 'decisions', 'openQuestions', 'targetFlow', 'authorizationQuote', 'executionMode'],
    properties: {
      operationId: { type: 'string', minLength: 1, maxLength: 128 },
      requestId: { type: ['string', 'null'] }, expectedRevision: { type: 'integer', minimum: 0 },
      status: { type: 'string', enum: ['draft', 'confirmed', 'withdrawn'] },
      executionMode: { type: 'string', enum: ['plan', 'execute'] },
      title: { type: 'string', maxLength: 8000 }, scope: { type: 'string', maxLength: 8000 },
      decisions: { type: 'string', maxLength: 8000 }, openQuestions: { type: 'string', maxLength: 8000 },
      targetFlow: { type: 'string', maxLength: 8000 }, authorizationQuote: { type: ['string', 'null'], maxLength: 8000 },
    },
  },
};

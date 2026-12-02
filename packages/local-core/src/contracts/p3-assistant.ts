import type { AssignmentActivity } from './step-evidence';
import type { AssignmentProposal, SpecialistExecutionFacts } from '@orquesta/business-orchestrator';
export type { SpecialistExecutionIntent, SpecialistResult, SpecialistRegistration, SpecialistExecutionFacts, SpecialistRevision, SpecialistExecutionData } from '@orquesta/business-orchestrator';
export type { AssignmentProposal, AssignmentPlanningIntent } from '@orquesta/business-orchestrator';
export const P3_ASSISTANT_ID = 'p3-assistant';
export const P3_COORDINATOR_ID = 'p3-coordinator';
export type ConversationRoleId = typeof P3_ASSISTANT_ID | typeof P3_COORDINATOR_ID | `p3-specialist-${string}`;
export function isP3Specialist(id: string): id is `p3-specialist-${string}` { return /^p3-specialist-[a-f0-9]{12}-[1-9][0-9]*$/.test(id); }
export interface AssistantContextView {
  initialized: boolean;
  projectId: string;
  agentId: ConversationRoleId;
  instructions: { text: string; revision: string | null; status: 'present' | 'missing'; path: string };
  savedRevision: string | null;
  appliedRevision: string | null;
  appliedAt: string | null;
  applicationState: 'not_started' | 'applied' | 'next_turn' | 'missing';
  sources: Array<{ path: string; bytes: number; status: 'present' | 'missing' }>;
}
export interface AssistantRequestItem {
  id: string;
  revision: number;
  status: 'draft' | 'confirmed' | 'withdrawn';
  title: string;
  scope: string;
  decisions: string;
  openQuestions: string;
  targetFlow: string;
  sourceMessageId: string;
  authorizationQuote: string | null;
  updatedAt: string;
  executionState: 'not_dispatched' | SpecialistExecutionView['state'];
  executionMode?: 'plan' | 'execute';
  planning?: AssignmentPlanningView | null;
  execution?: SpecialistExecutionView | null;
  conversation?: OrchestrationConversationItem[];
}

/** Read projection of host-authored handoffs and accepted result facts. Never a provider user message. */
export interface OrchestrationConversationItem {
  id: string;
  targetAgentId: string;
  senderAgentId: string;
  senderLabel: string;
  kind: 'handoff' | 'result';
  createdAt: string;
  text: string;
  title: string;
  threadId: string | null;
  turnId: string | null;
  work?: SpecialistExecutionView;
  review?: SpecialistExecutionFacts['review'];
  requestRevision?: number;
  outputs?: AssignmentOutput[];
}

export interface AssignmentArtifactRef {
  executionId: string;
  attempt: number;
  path: string;
}

export const MAX_ASSIGNMENT_ARTIFACT_PREVIEW_BYTES = 256 * 1024;

export interface AssignmentArtifactPreview {
  path: string;
  text: string;
}

export interface AssignmentOutput {
  executionId: string;
  attempt: number;
  title: string;
  agentId: string;
  agentLabel: string;
  accepted: boolean;
  artifacts: NonNullable<SpecialistExecutionFacts['result']>['artifacts'];
  checks: string[];
}

export interface SpecialistExecutionView extends SpecialistExecutionFacts {
  activity?: AssignmentActivity;
  activityOwner?: 'specialist' | 'coordinator';
  stepProgress?: import('./step-evidence').StepEvidenceDisplay;
  id: string; state: 'preparing' | 'working' | 'revising' | 'reviewing' | 'completed' | 'needs_revision' | 'failed' | 'unknown' | 'cancelled';
  attempt?: number; haltReason?: 'user_input' | 'legacy';
  usage?: { workTurns: number; reviewTurns: number; revisions: number };
}

export interface AssignmentPlanningView {
  intentId: string;
  requestRevision: number;
  state: 'queued' | 'planning' | 'ready' | 'failed' | 'unknown' | 'superseded';
  activity?: AssignmentActivity;
  coordinatorAgentId: typeof P3_COORDINATOR_ID;
  threadId: string | null;
  turnId: string | null;
  error: string | null;
  proposal: AssignmentProposal | null;
}
export interface AssignmentPlanningStart {
  requestId: string;
  expectedRevision: number;
  retryOf: string | null;
  requestedModel: string | null;
  effort: string | null;
}
export interface AssistantRequestUpdate {
  operationId: string;
  requestId: string | null;
  expectedRevision: number;
  status: AssistantRequestItem['status'];
  title: string;
  scope: string;
  decisions: string;
  openQuestions: string;
  targetFlow: string;
  authorizationQuote: string | null;
  executionMode?: 'plan' | 'execute';
}

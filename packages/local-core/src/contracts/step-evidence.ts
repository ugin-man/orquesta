import type { SpecialistResult } from '@orquesta/business-orchestrator';

export type StepStatus =
  | 'queued'
  | 'preparing'
  | 'working'
  | 'revising'
  | 'reviewing'
  | 'completed'
  | 'needs_revision'
  | 'failed'
  | 'unknown'
  | 'cancelled';

export type AssignmentActivity = 'queued' | 'accepted' | 'running' | 'settling' | 'unconfirmed';

export interface StepEvidence {
  readonly stepId: string;
  readonly specialistId: string;
  readonly specialistLabel?: string;
  readonly taskId?: string | null;
  readonly taskTitle: string;
  readonly agentId?: string;
  readonly status: StepStatus;
  readonly activity?: AssignmentActivity;
  readonly activityOwner?: 'specialist' | 'coordinator';
  readonly result?: string | null;
  readonly evidence?: Pick<SpecialistResult, 'artifacts' | 'checks'>;
}

export interface StepEvidenceDisplay {
  readonly total: number;
  readonly counts: Readonly<Record<StepStatus, number>>;
  readonly activeCount: number;
  readonly overallStatus: StepStatus | 'empty' | 'mixed';
  readonly steps: readonly StepEvidence[];
}

/**
 * Accepts proposal-ordered, normalized evidence. Callers map raw states
 * before aggregation. Here, 'completed' requires orchestrator confirmation.
 * Aggregate states are a shared status, 'empty', or 'mixed'. The counts
 * distinguish actively progressing steps from queued or unresolved steps.
 */
export function aggregateStepEvidence(evidence: readonly StepEvidence[]): StepEvidenceDisplay {
  const counts: Record<StepStatus, number> = {
    queued: 0,
    preparing: 0,
    working: 0,
    revising: 0,
    reviewing: 0,
    completed: 0,
    needs_revision: 0,
    failed: 0,
    unknown: 0,
    cancelled: 0,
  };
  const steps = evidence.map((step) => {
    counts[step.status] += 1;
    return { ...step };
  });

  const firstStatus = steps[0]?.status;
  const overallStatus = firstStatus === undefined
    ? 'empty'
    : counts[firstStatus] === steps.length ? firstStatus : 'mixed';

  return {
    total: steps.length,
    counts,
    activeCount: counts.preparing + counts.working + counts.revising + counts.reviewing,
    overallStatus,
    steps,
  };
}

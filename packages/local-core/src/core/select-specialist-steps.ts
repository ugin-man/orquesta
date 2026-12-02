export interface SpecialistStep {
  readonly id: string;
  readonly specialistId: string;
  readonly title: string;
  readonly description: string;
  readonly dependsOn: readonly string[];
}

export type SpecialistExecutionStatus =
  | 'preparing'
  | 'working'
  | 'revising'
  | 'reviewing'
  | 'completed'
  | 'needs_revision'
  | 'failed'
  | 'unknown'
  | 'cancelled';

export type SpecialistStepWaitingReason =
  | {
      kind: 'dependencies_incomplete';
      dependencies: Array<{
        stepId: string;
        status: Exclude<SpecialistExecutionStatus, 'completed'> | 'not_started';
      }>;
    }
  | {
      kind: 'specialist_busy';
      specialistId: string;
      stepId: string;
      status: SpecialistExecutionStatus | 'selected';
    };

export interface SpecialistStepSelection<Step extends SpecialistStep> {
  runnable: Step[];
  waiting: Array<{ step: Step; reason: SpecialistStepWaitingReason }>;
}

type Reservation = {
  stepId: string;
  status: SpecialistExecutionStatus | 'selected';
};

function holdsSpecialist(status: SpecialistExecutionStatus): boolean {
  return ['preparing', 'working', 'revising', 'reviewing', 'unknown'].includes(status);
}

/** Select the next independent steps from the coordinator's validated proposal. */
export function selectSpecialistSteps<Step extends SpecialistStep>(
  steps: readonly Step[],
  executions: ReadonlyMap<string, SpecialistExecutionStatus>,
  specialistAliases?: ReadonlyMap<string, string>,
): SpecialistStepSelection<Step> {
  const reservations = new Map<string, Reservation>();
  const runnable: Step[] = [];
  const waiting: SpecialistStepSelection<Step>['waiting'] = [];

  for (const step of steps) {
    const status = executions.get(step.id);
    if (status === undefined || !holdsSpecialist(status)) continue;

    const specialistId = specialistAliases?.get(step.specialistId) ?? step.specialistId;
    if (!reservations.has(specialistId)) {
      reservations.set(specialistId, { stepId: step.id, status });
    }
  }

  for (const step of steps) {
    if (executions.has(step.id)) continue;

    const dependencies: Extract<SpecialistStepWaitingReason, { kind: 'dependencies_incomplete' }>['dependencies'] = [];
    for (const stepId of step.dependsOn) {
      const status = executions.get(stepId) ?? 'not_started';
      if (status !== 'completed') dependencies.push({ stepId, status });
    }
    if (dependencies.length > 0) {
      waiting.push({ step, reason: { kind: 'dependencies_incomplete', dependencies } });
      continue;
    }

    const specialistId = specialistAliases?.get(step.specialistId) ?? step.specialistId;
    const reservation = reservations.get(specialistId);
    if (reservation) {
      waiting.push({ step, reason: { kind: 'specialist_busy', specialistId, ...reservation } });
      continue;
    }

    runnable.push(step);
    reservations.set(specialistId, { stepId: step.id, status: 'selected' });
  }

  return { runnable, waiting };
}

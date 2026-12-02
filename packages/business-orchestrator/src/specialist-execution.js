"use strict";

// Immutable handoff/result facts share the intake journal. Running state is
// derived from the existing PlacementTaskPort and MessageLedger, not this data.
const executionReducers = {
  'intake.execution.admitted'(state, event) {
    const execution = event.payload.execution;
    if (state.executions?.[execution.id]) throw new Error('execution_admission_conflict');
    return { ...state, executions: { ...state.executions, [execution.id]: execution } };
  },
  'intake.execution.fact'(state, event, batch) {
    const { executionId, kind, value, attempt = 0 } = event.payload;
    if (!state.executions?.[executionId]) throw new Error('execution_admission_missing');
    if (attempt > 0) {
      const prior = state.executionRevisions?.[executionId]?.[attempt];
      if (!prior) throw new Error('execution_revision_missing');
      return { ...state, executionRevisions: { ...state.executionRevisions, [executionId]: {
        ...state.executionRevisions[executionId], [attempt]: { ...prior,
          facts: { ...prior.facts, [kind]: value }, factTimes: { ...prior.factTimes, [kind]: batch.committed_at } } } } };
    }
    return { ...state, executionFactTimes: { ...state.executionFactTimes,
      [executionId]: { ...state.executionFactTimes?.[executionId], [kind]: batch.committed_at } }, executionFacts: { ...state.executionFacts,
      [executionId]: { ...state.executionFacts?.[executionId], [kind]: value } } };
  },
  'intake.execution.revision_admitted'(state, event) {
    const { executionId, revision } = event.payload;
    if (!state.executions?.[executionId] || state.executionRevisions?.[executionId]?.[revision.number]) throw new Error('execution_revision_conflict');
    return { ...state, executionRevisions: { ...state.executionRevisions,
      [executionId]: { ...state.executionRevisions?.[executionId], [revision.number]: revision } } };
  },
};
module.exports = { executionReducers };

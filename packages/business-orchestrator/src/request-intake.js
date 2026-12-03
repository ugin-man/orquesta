"use strict";
const { createHash } = require("node:crypto");
const { createEventStore } = require("@orquesta/event-store");
const { canonicalJson } = require("@orquesta/contracts");
const digest = value => createHash("sha256").update(canonicalJson(value)).digest("hex");
const TYPE = "intake.request.updated";
const SPECIALIST_FLOW = /^coordinator:(work|plan)\/p3-specialist-[a-f0-9]{12}-[1-9][0-9]*$/u;
const { planningReducers, validateAssignmentProposal } = require('./assignment-planning');
const { executionReducers } = require('./specialist-execution');

function validateRequestUpdate(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("intake_invalid");
  const keys = ["operationId", "requestId", "expectedRevision", "status", "title", "scope", "decisions", "openQuestions", "targetFlow", "authorizationQuote"];
  if (Object.keys(input).some(key => !keys.includes(key) && key !== 'executionMode') || keys.some(key => !Object.hasOwn(input, key))) throw new Error("intake_invalid");
  if (input.executionMode !== undefined && !['plan', 'execute'].includes(input.executionMode)) throw new Error('intake_invalid');
  for (const key of ["operationId", "title", "scope", "decisions", "openQuestions", "targetFlow"]) {
    if (typeof input[key] !== "string" || input[key].includes("\0") || input[key].length > (key === "operationId" ? 128 : 8000)) throw new Error("intake_invalid");
  }
  if (!input.operationId.trim() || !input.title.trim() || !input.scope.trim()) throw new Error("intake_invalid");
  const scopedFlow = SPECIALIST_FLOW.exec(input.targetFlow);
  if (/^coordinator:(?:work|plan)\//u.test(input.targetFlow)
    && (!scopedFlow || (input.executionMode && input.executionMode !== (scopedFlow[1] === "work" ? "execute" : "plan")))) {
    throw new Error("intake_specialist_flow_invalid");
  }
  if (input.requestId !== null && (typeof input.requestId !== "string" || !/^REQ-[a-f0-9]{24}$/.test(input.requestId))) throw new Error("intake_invalid");
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
    || !["draft", "confirmed", "withdrawn"].includes(input.status)
    || (input.authorizationQuote !== null && (typeof input.authorizationQuote !== "string" || input.authorizationQuote.length > 8000))) throw new Error("intake_invalid");
  return input;
}

function createRequestIntake({ stateRoot, projectId }) {
  const initialState = { requests: {}, operations: {} };
  const reducers = { ...planningReducers, ...executionReducers, [TYPE](state, event) {
    const { item, operationId, fingerprint } = event.payload;
    if ((state.requests[item.id]?.revision ?? 0) + 1 !== item.revision) throw new Error("intake_history_invalid");
    return { ...state, requests: { ...state.requests, [item.id]: item },
      operations: { ...state.operations, [operationId]: { fingerprint, item } } };
  } };
  const store = createEventStore({ stateRoot, workspaceId: projectId, reducers, initialState, preflightProjection: true });
  const read = () => {
    const result = store.replay({ claimedEventPrefixes: ["intake."] });
    // Existing journals predate a project field. Their first request IDs already
    // bind projectId + operationId, so verify that identity without rewriting them.
    for (const [operationId, operation] of Object.entries(result.state.operations)) {
      if (operation.item.revision === 1 && operation.item.id !== `REQ-${digest({ projectId, operationId }).slice(0, 24)}`) throw new Error('intake_project_mismatch');
    }
    return result;
  };
  const requests = state => Object.values(state.requests).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const planning = state => ({ intents: Object.values(state.planningIntents ?? {}), proposals: state.proposals ?? {} });
  const executions = state => ({ intents: Object.values(state.executions ?? {}), facts: state.executionFacts ?? {},
    factTimes: state.executionFactTimes ?? {}, revisions: state.executionRevisions ?? {} });
  return {
    list() { return requests(read().state); },
    planning() { return planning(read().state); },
    executions() { return executions(read().state); },
    snapshot() {
      const { state } = read();
      return { requests: requests(state), planning: planning(state), executions: executions(state) };
    },
    admitExecution(intentId, stepId) {
      const current = read(), intent = current.state.planningIntents?.[intentId];
      const request = intent && current.state.requests[intent.request.id];
      const proposal = current.state.proposals?.[intentId];
      if (!intent || !proposal || request?.revision !== intent.request.revision || request.status !== 'confirmed'
        || request.executionMode !== 'execute' || intent.request.executionMode !== 'execute') throw new Error('execution_not_entrusted');
      const step = stepId === undefined ? undefined : proposal.steps.find(item => item.id === stepId);
      if (stepId !== undefined && !step) throw new Error('execution_step_missing');
      const identity = step ? { projectId, intentId, stepId } : { projectId, intentId };
      const id = `EXEC-${digest(identity).slice(0, 24)}`;
      if (current.state.executions?.[id]) return current.state.executions[id];
      if (!step && proposal.specialists.length > 1) throw new Error('execution_step_required');
      if (step && (proposal.specialists.length === 1 || Object.values(current.state.executions ?? {}).some(value => value.intentId === intentId && !value.stepId))) throw new Error('execution_scope_conflict');
      const execution = { id, intentId, requestId: request.id, requestRevision: request.revision,
        ...(step ? { stepId, specialistId: step.specialistId } : {}),
        proposalHash: digest(proposal), createdAt: new Date().toISOString() };
      store.commit({ expected_revision: current.cursor.journalSequence, batch_id: `execution-${id}`,
        actor: { type: 'system', id: 'core' }, correlation_id: intentId,
        events: [{ event_id: `execution-${id}`, schema_version: 1, type: 'intake.execution.admitted', payload: { execution }, evidence_refs: [`message:${intentId}`] }] });
      return execution;
    },
    admitRevision(executionId, afterAttempt) {
      const current = read(), execution = current.state.executions?.[executionId];
      const request = execution && current.state.requests[execution.requestId];
      if (!execution || request?.revision !== execution.requestRevision || request.status !== 'confirmed' || request.executionMode !== 'execute') throw new Error('execution_not_entrusted');
      if (!Number.isSafeInteger(afterAttempt) || afterAttempt < 0) throw new Error('execution_revision_not_allowed');
      const revisions = current.state.executionRevisions?.[executionId] ?? {};
      if (revisions[afterAttempt + 1]) return revisions[afterAttempt + 1];
      const original = current.state.executionFacts?.[executionId] ?? {};
      const previous = afterAttempt === 0 ? original : revisions[afterAttempt]?.facts;
      if (original.failure || original.cancelled || Math.max(0, ...Object.keys(revisions).map(Number)) !== afterAttempt
        || !previous?.result || !previous.review || previous.review.accepted || typeof previous.review.revisionInstructions !== 'string'
        || !previous.review.revisionInstructions.trim()) throw new Error('execution_revision_not_allowed');
      const revision = { number: afterAttempt + 1, feedback: previous.review.revisionInstructions, createdAt: new Date().toISOString(), facts: {}, factTimes: {} };
      const id = `${executionId}-revision-${revision.number}`;
      store.commit({ expected_revision: current.cursor.journalSequence, batch_id: id,
        actor: { type: 'system', id: 'core' }, correlation_id: executionId,
        events: [{ event_id: id, schema_version: 1, type: 'intake.execution.revision_admitted', payload: { executionId, revision }, evidence_refs: [`execution:${executionId}`] }] });
      return revision;
    },
    recordExecutionFact(executionId, kind, value, attempt = 0) {
      if (!['registered', 'result', 'review', 'failure', 'cancelled'].includes(kind)
        || !value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value).length > 48000) throw new Error('execution_fact_invalid');
      const current = read();
      if (!current.state.executions?.[executionId]) throw new Error('execution_admission_missing');
      if (!Number.isSafeInteger(attempt) || attempt < 0 || (attempt > 0 && (!['result', 'review'].includes(kind)
        || !current.state.executionRevisions?.[executionId]?.[attempt]))) throw new Error('execution_fact_attempt_invalid');
      const prior = attempt === 0 ? current.state.executionFacts?.[executionId]?.[kind] : current.state.executionRevisions[executionId][attempt].facts[kind];
      if (prior) { if (digest(prior) !== digest(value)) throw new Error('execution_fact_conflict'); return prior; }
      const id = attempt === 0 ? `${executionId}-${kind}` : `${executionId}-revision-${attempt}-${kind}`;
      store.commit({ expected_revision: current.cursor.journalSequence, batch_id: id,
        actor: { type: 'system', id: 'core' }, correlation_id: executionId,
        events: [{ event_id: id, schema_version: 1, type: 'intake.execution.fact',
          payload: { executionId, kind, value, attempt }, evidence_refs: [`execution:${executionId}`] }] });
      return value;
    },
    requestPlanning({ requestId, expectedRevision, requestedModel = null, effort = null, attempt = 0 }) {
      const current = read();
      const request = current.state.requests[requestId];
      if (!request || request.revision !== expectedRevision || request.status !== 'confirmed') throw new Error('planning_request_not_current');
      if (!Number.isSafeInteger(attempt) || attempt < 0
        || ![requestedModel, effort].every(value => value === null || typeof value === 'string' && value.trim() && value.length <= 256)) throw new Error('planning_request_invalid');
      const id = `PLAN-${digest({ projectId, requestId, expectedRevision, attempt }).slice(0, 24)}`;
      const previous = current.state.planningIntents?.[id];
      if (previous) return previous;
      const intent = { id, request: structuredClone(request), attempt, requestedModel, effort, createdAt: new Date().toISOString() };
      store.commit({ expected_revision: current.cursor.journalSequence, batch_id: `plan-${id}`, actor: { type: 'system', id: 'core' }, correlation_id: request.sourceMessageId,
        events: [{ event_id: `plan-${id}`, schema_version: 1, type: 'intake.planning.requested', payload: { intent }, evidence_refs: [`message:${request.sourceMessageId}`] }] });
      return intent;
    },
    saveProposal(intentId, raw) {
      const proposal = validateAssignmentProposal(raw);
      const current = read(), intent = current.state.planningIntents?.[intentId];
      const request = intent && current.state.requests[intent.request.id];
      if (!intent || request?.revision !== intent.request.revision || request.status !== 'confirmed') throw new Error('planning_request_superseded');
      const prior = current.state.proposals?.[intentId];
      if (prior) { if (digest(prior) !== digest(proposal)) throw new Error('planning_proposal_conflict'); return prior; }
      store.commit({ expected_revision: current.cursor.journalSequence, batch_id: `proposal-${intentId}`, actor: { type: 'agent', id: 'p3-coordinator' }, correlation_id: intentId,
        events: [{ event_id: `proposal-${intentId}`, schema_version: 1, type: 'intake.planning.proposed', payload: { intentId, proposal }, evidence_refs: [`message:${intentId}`] }] });
      return proposal;
    },
    update(raw, source) {
      const input = validateRequestUpdate(raw);
      if (!source || !source.messageId || typeof source.text !== "string") throw new Error("intake_source_required");
      const fingerprint = digest({ input, actor: source.kind });
      const current = read();
      const prior = current.state.operations[input.operationId];
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error("intake_operation_conflict");
        return prior.item;
      }
      if (input.status === "confirmed" && source.kind !== "user"
        && (!input.authorizationQuote?.trim() || !source.text.includes(input.authorizationQuote))) {
        throw new Error("intake_authorization_quote_required");
      }
      const id = input.requestId ?? `REQ-${digest({ projectId, operationId: input.operationId }).slice(0, 24)}`;
      const existing = current.state.requests[id];
      if ((existing?.revision ?? 0) !== input.expectedRevision || (input.requestId !== null && !existing)) throw new Error("intake_revision_conflict");
      if (!existing && input.status === "withdrawn") throw new Error("intake_invalid_transition");
      const modeFromFlow = input.targetFlow === 'coordinator:work' || SPECIALIST_FLOW.exec(input.targetFlow)?.[1] === 'work'
        ? 'execute' : 'plan';
      const item = { id, revision: input.expectedRevision + 1, status: input.status,
        title: input.title, scope: input.scope, decisions: input.decisions, openQuestions: input.openQuestions,
        targetFlow: input.targetFlow, sourceMessageId: source.messageId,
        authorizationQuote: input.status === "confirmed" ? input.authorizationQuote : null,
        updatedAt: new Date().toISOString(), executionState: "not_dispatched",
        // Existing threads can designate a specialist with the original tool schema.
        executionMode: input.executionMode ?? modeFromFlow };
      store.commit({ expected_revision: current.cursor.journalSequence,
        batch_id: `intake-${digest(input.operationId)}`, actor: { type: source.kind, id: source.kind === "user" ? "desktop-user" : "p3-assistant" },
        correlation_id: source.messageId,
        events: [{ event_id: `intake-event-${digest(input.operationId)}`, schema_version: 1, type: TYPE,
          payload: { item, operationId: input.operationId, fingerprint }, evidence_refs: [`message:${source.messageId}`] }] });
      return item;
    },
  };
}
module.exports = { createRequestIntake, validateRequestUpdate };

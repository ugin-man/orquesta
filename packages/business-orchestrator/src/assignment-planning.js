"use strict";

const text = (value, limit = 2000) => typeof value === "string" && value.trim().length > 0 && value.length <= limit && !value.includes("\0");
const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const strings = value => Array.isArray(value) && value.every(item => text(item));
const identifier = value => typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value);

function validateAssignmentProposal(value) {
  const invalid = () => { throw new Error("planning_proposal_invalid"); };
  if (!exact(value, ["summary", "acceptanceCriteria", "specialists", "steps", "openQuestions"])
    || !text(value.summary) || !strings(value.acceptanceCriteria) || !value.acceptanceCriteria.length
    || !strings(value.openQuestions) || !Array.isArray(value.specialists) || !value.specialists.length
    || !Array.isArray(value.steps) || !value.steps.length || JSON.stringify(value).length > 48_000) invalid();
  const specialists = new Set();
  for (const item of value.specialists) {
    if (!exact(item, ["id", "title", "specialty", "existingAgentId", "model", "effort", "contextRefs", "requiredSkills", "requiredTools"])
      || !identifier(item.id) || specialists.has(item.id) || !text(item.title) || !text(item.specialty)
      || ![item.existingAgentId, item.model, item.effort].every(part => part === null || text(part, 256))
      || !strings(item.contextRefs) || !strings(item.requiredSkills) || !strings(item.requiredTools)) invalid();
    specialists.add(item.id);
  }
  const steps = new Map();
  for (const item of value.steps) {
    if (!exact(item, ["id", "title", "description", "specialistId", "dependsOn"])
      || !identifier(item.id) || steps.has(item.id) || !text(item.title) || !text(item.description)
      || !specialists.has(item.specialistId) || !strings(item.dependsOn)
      || new Set(item.dependsOn).size !== item.dependsOn.length) invalid();
    steps.set(item.id, item);
  }
  const visited = new Set(), visiting = new Set();
  function visit(id) {
    if (!steps.has(id) || visiting.has(id)) invalid();
    if (visited.has(id)) return;
    visiting.add(id);
    steps.get(id).dependsOn.forEach(visit);
    visiting.delete(id); visited.add(id);
  }
  steps.forEach(item => visit(item.id));
  return value;
}

// Planning is semantic intake, before executable WorkOrder contracts exist.
// Delivery/running/failed states stay in MessageLedger, not in this projection.
const planningReducers = {
  'intake.planning.requested'(state, event) {
    const intent = event.payload.intent;
    if (state.planningIntents?.[intent.id]) throw new Error('planning_history_conflict');
    return { ...state, planningIntents: { ...state.planningIntents, [intent.id]: intent } };
  },
  'intake.planning.proposed'(state, event) {
    const { intentId, proposal } = event.payload;
    if (!state.planningIntents?.[intentId]) throw new Error('planning_history_invalid');
    validateAssignmentProposal(proposal);
    return { ...state, proposals: { ...state.proposals, [intentId]: proposal } };
  },
};
module.exports = { validateAssignmentProposal, planningReducers };

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createRequestIntake, validateAssignmentProposal } = require('../src');
const proposal = () => ({ summary: '小さく実装して確認する', acceptanceCriteria: ['empty.txt がある'], openQuestions: [],
  specialists: [{ id: 'files', title: 'ファイル担当', specialty: 'ファイル作成と検証', existingAgentId: null, model: null, effort: null, contextRefs: [], requiredSkills: [], requiredTools: ['project file write'] }],
  steps: [{ id: 'create', title: 'ファイルを作る', description: '空ファイルを作成してサイズを確認する', specialistId: 'files', dependsOn: [] }] });
function fixture() {
  const input = { stateRoot: mkdtempSync(join(tmpdir(), 'orquesta-planning-business-')), projectId: 'project-1' };
  const store = createRequestIntake(input);
  const update = { operationId: 'one', requestId: null, expectedRevision: 0, status: 'confirmed', title: '空ファイル', scope: 'empty.txt を一つ作る', decisions: '', openQuestions: '', targetFlow: '', authorizationQuote: '任せる' };
  const source = { kind: 'agent', messageId: 'user-one', text: '任せる' };
  const item = store.update(update, source);
  return { store, input, item, update, source };
}
test('planning and proposal use the existing intake journal, survive reopen, and never create a WorkOrder', () => {
  const { store, input, item } = fixture();
  assert.equal(store.planning().intents.length, 0, 'saved old confirmed requests must not auto-start');
  const intent = store.requestPlanning({ requestId: item.id, expectedRevision: 1 });
  assert.deepEqual(store.requestPlanning({ requestId: item.id, expectedRevision: 1 }), intent);
  assert.deepEqual(store.saveProposal(intent.id, proposal()), proposal());
  assert.deepEqual(store.saveProposal(intent.id, proposal()), proposal());
  const reopened = createRequestIntake(input);
  assert.equal(reopened.planning().intents.length, 1);
  assert.deepEqual(reopened.planning().proposals[intent.id], proposal());
  assert.equal(reopened.list()[0].executionState, 'not_dispatched');
  assert.throws(() => store.saveProposal(intent.id, { ...proposal(), summary: '別の案' }), /proposal_conflict/);
});
test('revision and withdrawal invalidate old proposals without destroying the frozen packet', () => {
  const { store, item, source, update } = fixture();
  const intent = store.requestPlanning({ requestId: item.id, expectedRevision: 1 });
  store.update({ ...update, requestId: item.id, expectedRevision: 1, operationId: 'two', status: 'withdrawn' }, source);
  assert.equal(store.planning().intents[0].request.status, 'confirmed');
  assert.throws(() => store.saveProposal(intent.id, proposal()), /superseded/);
  assert.throws(() => store.requestPlanning({ requestId: item.id, expectedRevision: 2 }), /not_current/);
});
test('cross-project ID reuse cannot address another intake', () => {
  const { item } = fixture(), other = fixture();
  const empty = createRequestIntake({ ...other.input, projectId: 'different' });
  assert.throws(() => empty.requestPlanning({ requestId: item.id, expectedRevision: 1 }));
});
test('proposal rejects cycles, nonexistent specialist IDs, duplicate steps and unbounded payloads', () => {
  const base = proposal(); assert.deepEqual(validateAssignmentProposal(base), base);
  for (const steps of [[{ ...base.steps[0], dependsOn: ['create'] }], [{ ...base.steps[0], specialistId: 'invented' }], [base.steps[0], base.steps[0]], [{ ...base.steps[0], dependsOn: ['unknown'] }]]) {
    assert.throws(() => validateAssignmentProposal({ ...base, steps }), /invalid/);
  }
  assert.throws(() => validateAssignmentProposal({ ...base, summary: 'x'.repeat(2001) }), /invalid/);
  assert.throws(() => validateAssignmentProposal({ ...base, automaticExecution: true }), /invalid/);
});

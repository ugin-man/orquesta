'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createRequestIntake } = require('../src');

function fixture() {
  const input = { stateRoot: mkdtempSync(join(tmpdir(), 'orquesta-revision-')), projectId: 'project-1' };
  const store = createRequestIntake(input);
  const update = { operationId: 'one', requestId: null, expectedRevision: 0, status: 'confirmed', title: '3 files',
    scope: 'Create a, b, c', decisions: '', openQuestions: '', targetFlow: 'coordinator:work', authorizationQuote: 'Do it' };
  const source = { kind: 'user', messageId: 'user-one', text: 'Do it' };
  const item = store.update(update, source);
  const intent = store.requestPlanning({ requestId: item.id, expectedRevision: 1 });
  store.saveProposal(intent.id, { summary: '3 files', acceptanceCriteria: ['all three exist'], openQuestions: [],
    specialists: [{ id: 'files', title: 'Files', specialty: 'files', existingAgentId: null, model: null, effort: null, contextRefs: [], requiredSkills: [], requiredTools: [] }],
    steps: [{ id: 'create', title: 'Create', description: 'Write three files', specialistId: 'files', dependsOn: [] }] });
  const execution = store.admitExecution(intent.id);
  return { store, input, update, source, item, execution };
}
function reject(f, attempt, instructions = 'Add c, keep a and b') {
  f.store.recordExecutionFact(f.execution.id, 'result', { summary: `Attempt ${attempt}`, artifacts: [], checks: [], outcome: 'completed' }, attempt);
  f.store.recordExecutionFact(f.execution.id, 'review', { accepted: false, summary: 'c is missing', revisionInstructions: instructions }, attempt);
}

test('corrections retain the same execution and submissions through restart and acceptance', () => {
  const f = fixture(); reject(f, 0);
  const first = f.store.admitRevision(f.execution.id, 0);
  assert.deepEqual(first, f.store.admitRevision(f.execution.id, 0));
  reject(f, 1); f.store.admitRevision(f.execution.id, 1); reject(f, 2);
  const reopened = createRequestIntake(f.input), data = reopened.executions();
  assert.equal(data.intents.length, 1);
  assert.equal(data.facts[f.execution.id].result.summary, 'Attempt 0');
  assert.equal(data.revisions[f.execution.id][1].facts.result.summary, 'Attempt 1');
  assert.equal(data.revisions[f.execution.id][2].facts.result.summary, 'Attempt 2');
  assert.ok(data.revisions[f.execution.id][2].factTimes.review);
  const third = reopened.admitRevision(f.execution.id, 2);
  assert.deepEqual(third, reopened.admitRevision(f.execution.id, 2));
  reopened.recordExecutionFact(f.execution.id, 'result', { summary: 'Added c', artifacts: [], checks: [], outcome: 'completed' }, 3);
  reopened.recordExecutionFact(f.execution.id, 'review', { accepted: true, summary: 'All three exist', revisionInstructions: null }, 3);
  assert.equal(createRequestIntake(f.input).executions().revisions[f.execution.id][3].facts.review.accepted, true);
  assert.throws(() => reopened.admitRevision(f.execution.id, 3), /revision_not_allowed/);
  assert.throws(() => reopened.recordExecutionFact(f.execution.id, 'result', { summary: 'overwrite' }, 1), /fact_conflict/);
});

test('clarification, acceptance, cancellation and changed requests cannot start a correction', () => {
  for (const mode of ['clarify', 'accepted', 'cancelled', 'changed']) {
    const f = fixture();
    if (mode === 'accepted') {
      f.store.recordExecutionFact(f.execution.id, 'review', { accepted: true, summary: 'done', revisionInstructions: null });
    } else reject(f, 0, mode === 'clarify' ? null : 'Fix c');
    if (mode === 'cancelled') f.store.recordExecutionFact(f.execution.id, 'cancelled', { reason: 'user stopped' });
    if (mode === 'changed') f.store.update({ ...f.update, operationId: 'two', requestId: f.item.id, expectedRevision: 1, scope: 'Different work' }, f.source);
    assert.throws(() => f.store.admitRevision(f.execution.id, 0), /execution_(revision_not_allowed|not_entrusted)/);
    assert.equal(Object.keys(f.store.executions().revisions).length, 0);
  }
});

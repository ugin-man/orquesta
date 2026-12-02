"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createRequestIntake } = require('../src/request-intake');
const update = (extra = {}) => ({ operationId: 'op-1', requestId: null, expectedRevision: 0, status: 'draft',
  title: '相談の依頼', scope: 'ヘッダーをシンプルにする', decisions: '', openQuestions: '色はまだ未決定', targetFlow: '', authorizationQuote: null, ...extra });
const source = { kind: 'agent', messageId: 'user-message-1', text: 'ヘッダーの修正はこの方針で任せる。色は相談中。' };
const create = () => { const input = { stateRoot: mkdtempSync(join(tmpdir(), 'orquesta-intake-test-')), projectId: 'project-1' }; return { input, store: createRequestIntake(input) }; };

test('draft / confirmed / changed / withdrawn persist, with no execution or fake WorkOrder', () => {
  const { store, input } = create();
  const draft = store.update(update(), source);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.executionState, 'not_dispatched');
  const confirmed = store.update(update({ operationId: 'op-2', requestId: draft.id, expectedRevision: 1,
    status: 'confirmed', authorizationQuote: 'ヘッダーの修正はこの方針で任せる。' }), source);
  assert.equal(confirmed.revision, 2);
  assert.equal(confirmed.openQuestions, '色はまだ未決定');
  const reopened = createRequestIntake(input);
  assert.deepEqual(reopened.list(), [confirmed]);
  const changed = reopened.update(update({ operationId: 'op-3', requestId: draft.id, expectedRevision: 2, scope: '新しい案はまだ相談だけ' }), source);
  assert.equal(changed.status, 'draft');
  const withdrawn = reopened.update(update({ operationId: 'op-4', requestId: draft.id, expectedRevision: 3, status: 'withdrawn' }), source);
  assert.equal(withdrawn.executionState, 'not_dispatched');
});

test('unknown authorization, stale revision, and changed payload under the same operation ID are rejected', () => {
  const { store } = create();
  assert.throws(() => store.update(update({ status: 'confirmed', authorizationQuote: '許可していない' }), source), /authorization/);
  const draft = store.update(update(), source);
  assert.deepEqual(store.update(update(), source), draft);
  assert.throws(() => store.update(update({ scope: '違う仕事' }), source), /operation_conflict/);
  assert.throws(() => store.update(update({ operationId: 'op-2', requestId: draft.id, expectedRevision: 0 }), source), /revision_conflict/);
});

test('explicit UI confirmation is retained as a user action, not fabricated assistant authorization', () => {
  const { store } = create(); const draft = store.update(update(), source);
  const confirmed = store.update(update({ operationId: 'ui-1', requestId: draft.id, expectedRevision: 1, status: 'confirmed', authorizationQuote: 'この内容で依頼を確定' }),
    { kind: 'user', messageId: 'ui-1', text: 'この内容で依頼を確定' });
  assert.equal(confirmed.sourceMessageId, 'ui-1');
  assert.equal(confirmed.status, 'confirmed');
});

test('a specialist-qualified plan cannot become executable through a conflicting mode', () => {
  const { store } = create();
  const targetFlow = 'coordinator:plan/p3-specialist-0123456789ab-1';
  assert.throws(() => store.update(update({ targetFlow, executionMode: 'execute' }), source), /specialist_flow_invalid/);
  assert.throws(() => store.update(update({ targetFlow: 'coordinator:work/missing-id' }), source), /specialist_flow_invalid/);
  assert.equal(store.update(update({ targetFlow }), source).executionMode, 'plan');
});

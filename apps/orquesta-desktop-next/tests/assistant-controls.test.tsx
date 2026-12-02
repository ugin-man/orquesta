import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AssistantControls } from '../src/features/workspace/AssistantControls';
import type { ApplicationStore } from '../src/application/store';
import type { AssistantContextView, AssistantRequestItem } from '../src/domain/models';

const context = (text = '', revision = 'a'): AssistantContextView => ({
  initialized: true, projectId: 'p1', agentId: 'p3-assistant',
  instructions: { text, revision, status: 'present', path: 'USER_INSTRUCTIONS.md' },
  savedRevision: revision, appliedRevision: null, appliedAt: null, applicationState: 'not_started', sources: [],
});
beforeEach(() => {
  // JSDOM has no modal implementation; Chrome checks cover actual focus/inertness.
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
afterEach(cleanup);

test('edits an empty instruction file and displays the saved revision, not false applied state', async () => {
  const source = vi.fn().mockResolvedValueOnce(context()).mockResolvedValueOnce(context('短く答える', 'b'));
  render(<AssistantControls locale="ja" store={{ assistantContext: source } as unknown as ApplicationStore} />);
  fireEvent.click(screen.getByRole('button', { name: '個別指示' }));
  const input = await screen.findByLabelText('いつも守ってほしいこと');
  expect(input).toHaveValue('');
  fireEvent.change(input, { target: { value: '短く答える' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(source).toHaveBeenLastCalledWith({ action: 'save', targetAgentId: 'p3-assistant', text: '短く答える', expectedRevision: 'a' }));
  expect(await screen.findByText('保存済み · 最初の応答で適用')).toBeInTheDocument();
  expect(screen.queryByText('この保存版を会話に適用済み')).toBeNull();
});

test('external conflict preserves the draft and exposes the latest external text before another save', async () => {
  const source = vi.fn().mockResolvedValueOnce(context('初期'))
    .mockRejectedValueOnce(new Error('assistant_context_conflict'))
    .mockResolvedValueOnce(context('外部の変更', 'b'))
    .mockResolvedValueOnce(context('編集中', 'c'));
  render(<AssistantControls locale="ja" store={{ assistantContext: source } as unknown as ApplicationStore} />);
  fireEvent.click(screen.getByRole('button', { name: '個別指示' }));
  const input = await screen.findByLabelText('いつも守ってほしいこと');
  fireEvent.change(input, { target: { value: '編集中' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByRole('alert');
  expect(input).toHaveValue('編集中');
  fireEvent.click(screen.getByRole('button', { name: '最新を読み込む' }));
  expect(await screen.findByText('外部の変更')).toBeInTheDocument();
  expect(input).toHaveValue('編集中');
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(source).toHaveBeenLastCalledWith({ action: 'save', targetAgentId: 'p3-assistant', text: '編集中', expectedRevision: 'b' }));
});

test('request confirmation is explicitly still undispatched and carries its expected revision', async () => {
  const item: AssistantRequestItem = { id: 'REQ-123', revision: 1, status: 'draft', title: 'ヘッダー', scope: '重複名のみ削除', decisions: '', openQuestions: '色は相談中', targetFlow: '', sourceMessageId: 'm1', authorizationQuote: null, updatedAt: '', executionState: 'not_dispatched' };
  const source = vi.fn().mockResolvedValueOnce([item]).mockResolvedValueOnce([{ ...item, revision: 2, status: 'confirmed' }]);
  render(<AssistantControls locale="ja" store={{ assistantRequests: source } as unknown as ApplicationStore} />);
  fireEvent.click(screen.getByRole('button', { name: '依頼と結果' }));
  fireEvent.click(await screen.findByRole('button', { name: 'この内容で確定' }));
  expect(await screen.findByText('依頼済み')).toBeInTheDocument();
  expect(source).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'REQ-123', expectedRevision: 1, status: 'confirmed' }));
  expect(screen.queryByRole('button', { name: '実行' })).toBeNull();
});

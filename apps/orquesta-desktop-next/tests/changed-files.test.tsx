import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import type { ConversationActivity } from '../src/domain/models';
import { ChangedFiles } from '../src/features/thread/ChangedFiles';

test('shows all projected files and invokes the host action with the chosen change and its source', async () => {
  const user = userEvent.setup();
  const changes = Array.from({ length: 10 }, (_, index) => ({
    path: `~/project/src/index-${index}.ts`,
    kind: 'modified',
    addedLines: 1,
    removedLines: 2,
    originalBytes: 142,
  }));
  const activity: Extract<ConversationActivity, { kind: 'file_change' }> = {
    kind: 'file_change',
    id: 'activity-a',
    itemId: 'item-a',
    targetAgentId: 'agent-a',
    threadId: 'thread-a',
    turnId: 'turn-a',
    state: 'completed',
    title: 'Edited files',
    createdAt: '2026-08-17T00:00:02.000Z',
    updatedAt: '2026-08-17T00:00:02.000Z',
    lastJournalSequence: 4,
    details: { changes, changeCount: 12, changesTruncated: true, contentOmitted: true },
  };
  const onOpenChangedFile = vi.fn();
  render(<ChangedFiles activity={activity} locale="ja" onOpenChangedFile={onOpenChangedFile} />);

  const first = screen.getByRole('button', { name: changes[0].path });
  const last = screen.getByRole('button', { name: changes[9].path });
  expect(screen.getByText('ほか 2 件')).toBeVisible();
  first.focus();
  await user.keyboard('{End}');
  expect(last).toHaveFocus();
  await user.keyboard(' ');
  expect(last).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText('変更')).toBeVisible();
  expect(onOpenChangedFile).not.toHaveBeenCalled();
  await user.tab();
  expect(screen.getByRole('button', { name: 'マップで探す' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(onOpenChangedFile).toHaveBeenCalledExactlyOnceWith({
    threadId: activity.threadId,
    turnId: activity.turnId,
    targetAgentId: activity.targetAgentId,
    activityId: activity.id,
    change: changes[9],
  });
});

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { LucaProjectObservation } from '../src/features/workspace/LucaProjectObservation';
import { ProjectMapPanel } from '../src/features/workspace/ProjectMapPanel';
import { P3Journey, PREVIEW_WORK_START_MS } from '../src/testing/p3-journey';
import { previewSnapshot } from '../src/testing/preview-client';

afterEach(cleanup);

describe('ProjectMapPanel', () => {
  test('keeps plan work, actual files, and durable records in separate regions', () => {
    const onFindFile = vi.fn();
    const onOpenConversation = vi.fn();
    const snapshot = {
      ...previewSnapshot,
      projectMap: {
        files: [{ path: 'src/map.tsx', kind: 'file' as const }],
        activities: [{
          id: 'direction-2', kind: 'decision', title: 'Selected direction', source: 'review', actor: 'owner',
          evidenceRefs: ['src/map.tsx'], links: [{ label: 'Review', href: 'https://example.test/review' }],
          planStatus: 'agreed', supersedes: ['trial-1', 'imported-ref'],
          related: ['plan-1'], adopts: ['trial-2'], details: 'Depth keeps overlapping objects distinguishable.',
        }, {
          id: 'trial-1', kind: 'trial', title: 'Try a 2D world', source: null, actor: null,
          evidenceRefs: [], links: [], planStatus: null, supersedes: [],
        }, {
          id: 'trial-2', kind: 'trial', title: 'Try a depth view', source: null, actor: null,
          evidenceRefs: [], links: [], planStatus: null, supersedes: [],
        }, {
          id: 'plan-1', kind: 'plan', title: 'Inspect clusters', source: null, actor: null,
          evidenceRefs: [], links: [], planStatus: 'idea', supersedes: [],
        }],
      },
    };
    render(<ProjectMapPanel snapshot={snapshot} locale="en" onFindFile={onFindFile} onOpenConversation={onOpenConversation} requests={[{
      id: 'draft', revision: 1, status: 'draft', title: 'Camera design discussion', scope: 'Camera direction',
      decisions: 'Keep the fixed camera.', openQuestions: '', targetFlow: '', sourceMessageId: 'human-camera',
      authorizationQuote: null, updatedAt: '', executionState: 'not_dispatched',
    }]} />);

    const graph = screen.getByRole('region', { name: 'Plan relationships' });
    expect(within(graph).getByRole('button', { name: /Inspect clusters Idea/ })).toBeInTheDocument();
    fireEvent.click(within(graph).getByRole('button', { name: /Selected direction/ }));
    const detail = screen.getByRole('complementary', { name: 'Selected record' });
    expect(within(detail).getByText('Depth keeps overlapping objects distinguishable.')).toBeInTheDocument();
    fireEvent.click(within(detail).getByText('Show sources'));
    fireEvent.click(within(detail).getByRole('button', { name: 'Open source conversation' }));
    expect(onOpenConversation).toHaveBeenCalledWith('owner', 'review');
    fireEvent.click(within(detail).getByRole('button', { name: 'Try a depth view' }));
    expect(within(detail).getByRole('heading', { name: 'Try a depth view' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Files & records' }));
    const plan = screen.getByRole('region', { name: 'Plan & work' });
    const files = screen.getByRole('region', { name: 'File tree' });
    const records = screen.getByRole('complementary', { name: 'Decisions & trials' });
    expect(within(plan).getByText(previewSnapshot.tasks[0].title)).toBeInTheDocument();
    const folder = within(files).getByRole('button', { name: /src/ });
    expect(folder).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(folder);
    expect(within(files).getByTitle('src/map.tsx')).toHaveTextContent('map.tsx');
    expect(within(records).getByRole('heading', { name: 'Selected direction' })).toBeInTheDocument();
    expect(within(records).getByText('Keep the fixed camera.')).toBeInTheDocument();
    expect(within(plan).queryByText('Camera design discussion')).toBeNull();
    expect(within(records).getByRole('link', { name: 'Try a 2D world' })).toHaveAttribute('href', '#project-record-trial-1');
    expect(within(records).getByText('imported-ref')).toBeInTheDocument();
    expect(within(plan).getByText('Idea')).toBeInTheDocument();
    expect(within(plan).getByRole('link', { name: 'Selected direction' })).toHaveAttribute('href', '#project-record-direction-2');
    expect(within(records).getByRole('link', { name: 'Inspect clusters (Idea)' })).toHaveAttribute('href', '#project-record-plan-1');
    expect(within(records).getByText('Superseded')).toBeInTheDocument();
    expect(within(records).getByRole('link', { name: 'Try a depth view' })).toHaveAttribute('href', '#project-record-trial-2');
    const direction = within(records).getByRole('heading', { name: 'Selected direction' }).closest('article')!;
    expect(within(direction).getByText('Depth keeps overlapping objects distinguishable.')).toBeInTheDocument();
    fireEvent.click(within(direction).getByText('Show sources'));
    fireEvent.click(within(direction).getByRole('button', { name: 'src/map.tsx' }));
    expect(onFindFile).toHaveBeenCalledWith('src/map.tsx');
    expect(within(records).getByRole('link', { name: /Review/ })).toHaveAttribute('href', 'https://example.test/review');
  });

  test('uses current turn evidence for map nodes and preserves the plan when connection evidence is stale', () => {
    const journey = new P3Journey();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      journey.send({ text: 'この内容で依頼します', targetAgentId: 'p3-assistant' } as Parameters<P3Journey['send']>[0]);
      clock.mockReturnValue(PREVIEW_WORK_START_MS);
      const snapshot = journey.snapshot(previewSnapshot);
      const requests = journey.requests();
      const view = render(<ProjectMapPanel snapshot={snapshot} locale="en" requests={requests} requestsVerified />);
      const graph = screen.getByRole('region', { name: 'Plan relationships' });
      expect(within(graph).getAllByRole('button', { name: /Working/ })).toHaveLength(3);
      view.rerender(<ProjectMapPanel snapshot={snapshot} locale="en" requests={requests} requestsVerified={false} />);
      expect(within(graph).queryByRole('button', { name: /Working/ })).toBeNull();
      expect(within(graph).getAllByRole('button', { name: /Checking execution status/ })).toHaveLength(3);
      expect(within(screen.getByRole('complementary', { name: 'Selected record' })).getByRole('heading', { name: '顧客CSVの保存前チェック' })).toBeInTheDocument();
    } finally {
      clock.mockRestore();
    }
  });

  test('states when the read seam has not supplied inventory or ledger entries', () => {
    render(<ProjectMapPanel snapshot={previewSnapshot} locale="en" />);
    fireEvent.click(screen.getByRole('button', { name: 'Files & records' }));
    expect(screen.getByText(/Project structure has not been read yet/)).toBeInTheDocument();
    expect(screen.getByText(/No persisted decisions or trials/)).toBeInTheDocument();
  });

  test('passes the newly added test path to Luca', () => {
    const project = { ...previewSnapshot.project, id: 'luca-test-growth' };
    localStorage.removeItem(`orquesta:test-growth:${project.id}`);
    const before = Array.from({ length: 10 }, (_, index) => `tests/existing-${index}.test.ts`);
    const snapshotFor = (paths: string[]) => ({ ...previewSnapshot, project, projectMap: {
      filesSource: 'filesystem' as const, files: paths.map(path => ({ path, kind: 'file' as const, testFile: true })),
      activities: [], testFiles: { count: paths.length, evidenceRefs: paths.slice(0, 8) },
    } });
    const store = { openSupportWithContext: vi.fn<(projectId: string, agentId: string, context: string) => 'opened'>(() => 'opened') };
    const ui = render(<LucaProjectObservation snapshot={snapshotFor(before)} locale="ja" store={store} />);
    expect(screen.queryByRole('button', { name: 'ルカに相談' })).toBeNull();
    ui.rerender(<LucaProjectObservation snapshot={snapshotFor([...before, 'tests/追加.test.ts'])} locale="ja" store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'ルカに相談' }));
    expect(store.openSupportWithContext).toHaveBeenCalledWith(project.id, 'orquesta-admin', expect.stringContaining('10 件から 11 件'));
    const context = store.openSupportWithContext.mock.calls[0]?.[2];
    expect(context).toContain('tests/追加.test.ts');
    expect(context).not.toContain('existing-0');
    expect(screen.queryByRole('button', { name: 'ルカに相談' })).toBeNull();
  });
});

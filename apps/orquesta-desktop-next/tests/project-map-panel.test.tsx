import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { createInitialApplicationState } from '../src/application/state';
import { LucaProjectObservation } from '../src/features/workspace/LucaProjectObservation';
import { ProjectMapPanel } from '../src/features/workspace/ProjectMapPanel';
import { previewSnapshot } from '../src/testing/preview-client';

describe('ProjectMapPanel', () => {
  test('keeps plan work, actual files, and durable records in separate regions', () => {
    const onFindFile = vi.fn();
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
    render(<ProjectMapPanel snapshot={snapshot} locale="en" onFindFile={onFindFile} requests={[{
      id: 'draft', revision: 1, status: 'draft', title: 'Camera design discussion', scope: 'Camera direction',
      decisions: 'Keep the fixed camera.', openQuestions: '', targetFlow: '', sourceMessageId: 'human-camera',
      authorizationQuote: null, updatedAt: '', executionState: 'not_dispatched',
    }]} />);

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

  test('states when the read seam has not supplied inventory or ledger entries', () => {
    render(<ProjectMapPanel snapshot={previewSnapshot} locale="en" />);
    expect(screen.getByText(/Project structure has not been read yet/)).toBeInTheDocument();
    expect(screen.getByText(/No persisted decisions or trials/)).toBeInTheDocument();
  });

  test('opens Luca with the newly added test path and keeps both conversation drafts', () => {
    const project = { ...previewSnapshot.project, id: 'luca-test-growth' };
    localStorage.removeItem(`orquesta:test-growth:${project.id}`);
    const before = Array.from({ length: 10 }, (_, index) => `tests/existing-${index}.test.ts`);
    const snapshotFor = (paths: string[]) => ({ ...previewSnapshot, project, projectMap: {
      filesSource: 'filesystem' as const, files: paths.map(path => ({ path, kind: 'file' as const, testFile: true })),
      activities: [], testFiles: { count: paths.length, evidenceRefs: paths.slice(0, 8) },
    } });
    const state = { ...createInitialApplicationState(), selectedProjectId: project.id, draft: 'my main draft', supportDraft: 'my Luca draft' };
    const store = { getState: () => state, openSupport: vi.fn((id: string) => { state.supportAgentId = id; }),
      setSupportDraft: vi.fn((draft: string) => { state.supportDraft = draft; }) };
    const ui = render(<LucaProjectObservation snapshot={snapshotFor(before)} locale="ja" store={store} />);
    expect(screen.queryByRole('button', { name: 'ルカに相談' })).toBeNull();
    ui.rerender(<LucaProjectObservation snapshot={snapshotFor([...before, 'tests/追加.test.ts'])} locale="ja" store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'ルカに相談' }));
    expect(store.openSupport).toHaveBeenCalledWith('orquesta-admin');
    expect(state.supportDraft).toContain('my Luca draft\n\n');
    expect(state.supportDraft).toContain('10 件から 11 件');
    expect(state.supportDraft).toContain('tests/追加.test.ts');
    expect(state.supportDraft).not.toContain('existing-0');
    expect(state.draft).toBe('my main draft');
    expect(screen.queryByRole('button', { name: 'ルカに相談' })).toBeNull();
  });
});

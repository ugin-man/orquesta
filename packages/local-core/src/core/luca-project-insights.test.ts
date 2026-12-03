import { afterEach, expect, test, vi } from 'vitest';
import type { ProjectMapUiSnapshot } from '../contracts/orquesta-ui';
import { LucaProjectInsights, type LucaInferenceRequest } from './luca-project-insights';

function map(paths: string[], overrides: Partial<ProjectMapUiSnapshot> = {}): ProjectMapUiSnapshot {
  return {
    activities: [], files: paths.map(path => ({ path, kind: 'file' })),
    filesSource: 'filesystem', testFiles: null, ...overrides,
  };
}

const copy = { title: 'Check the handoff', whyNow: 'The rollout file was added.', question: 'Which team should own the rollout?' };
const response = (id: string) => ({ show: true, ja: copy, en: copy, evidenceIds: [id] });

afterEach(() => vi.useRealTimers());

test('considers a burst in bounded batches without consuming records omitted from an inference', async () => {
  vi.useFakeTimers();
  const assessed: string[] = [];
  const generate = vi.fn(async (request: LucaInferenceRequest) => {
    const { records } = request.input as { records: Array<{ id: string; changed: boolean }> };
    expect(records.length).toBeLessThanOrEqual(24);
    assessed.push(...records.filter(record => record.changed).map(record => record.id));
    return { show: false };
  });
  const insights = new LucaProjectInsights(generate, vi.fn());
  insights.setConnected(true);
  insights.observe(map([]));
  const activities = Array.from({ length: 31 }, (_, index) => ({
    id: `decision:${index}`, title: `Topic${index}`, kind: 'decision',
    source: null, actor: 'specialist', evidenceRefs: [], links: [], planStatus: null, supersedes: [], createdAt: null,
  }));
  insights.observe(map([], { activities }));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(generate).toHaveBeenCalledTimes(3);
  expect(assessed.sort()).toEqual(activities.map(record => record.id).sort());
});

test('evaluates a coalesced filesystem delta once and ignores unchanged or partial inventory', async () => {
  vi.useFakeTimers();
  const generate = vi.fn(async (_request: LucaInferenceRequest) => response('e1'));
  const publish = vi.fn();
  const insights = new LucaProjectInsights(generate, publish);
  insights.setConnected(true);
  insights.observe(map([], { filesSource: 'inventory' }));
  insights.observe(map(['src/old.ts']));
  insights.observe(map([], { filesPartial: true }));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(generate).not.toHaveBeenCalled();

  insights.observe(map(['src/old.ts', 'release/rollout.md']));
  await vi.advanceTimersByTimeAsync(300);
  insights.observe(map(['release/rollout.md']));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(generate.mock.calls[0][0].input).toEqual({
    records: [],
    files: [
      { path: 'release/rollout.md', change: 'added', evidenceId: 'e1', changed: true },
      { path: 'src/old.ts', change: 'removed', evidenceId: 'e2', changed: true },
    ],
    fileCounts: { added: 1, removed: 1 },
  });
  expect(insights.current?.evidence).toEqual([{ kind: 'file', path: 'release/rollout.md', change: 'added' }]);
  insights.observe(map(['release/rollout.md']));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(generate).toHaveBeenCalledTimes(1);
});

test('stays quiet on a decline or invented citation and discards an old project result', async () => {
  vi.useFakeTimers();
  const generate = vi.fn<(request: LucaInferenceRequest, signal: AbortSignal) => Promise<unknown>>();
  generate.mockResolvedValueOnce({ show: false }).mockResolvedValueOnce(response('invented'));
  let finish: (reply: unknown) => void;
  generate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const publish = vi.fn();
  const insights = new LucaProjectInsights(generate, publish);
  insights.observe(map([]));
  insights.observe(map(['draft.md']));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(generate).not.toHaveBeenCalled();

  insights.setConnected(true);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(generate).toHaveBeenCalledTimes(1);
  insights.observe(map(['draft.md', 'verified.md']));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(generate).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(generate).toHaveBeenCalledTimes(2);
  insights.observe(map(['verified.md']));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(generate).toHaveBeenCalledTimes(3);
  const signal = generate.mock.calls[2][1];
  insights.reset();
  insights.observe(map(['unrelated-project.md']));
  expect(signal.aborted).toBe(true);
  finish!(response('e1'));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(insights.current).toBeUndefined();
  expect(publish).not.toHaveBeenCalled();
  expect(generate).toHaveBeenCalledTimes(3);
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import executionKernel from '@orquesta/execution-kernel';
import { expect, test } from 'vitest';
import type { ConversationRoleId } from '../contracts/p3-assistant';
import { readDirectProjectDecisions, recordDirectProjectDecision } from './direct-project-decisions';
import { projectSnapshotFromDocuments } from './repository-reader';

test('keeps an unstarted plan, its trial, a decision and the updated plan in the same project ledger', () => {
  const root = mkdtempSync(join(tmpdir(), 'orquesta-project-map-'));
  const source = { projectId: 'map', agentId: 'p3-assistant' as const, threadId: 'thread', turnId: 'turn', messageId: 'human' };
  const record = (args: unknown) => recordDirectProjectDecision(root, source, args);
  try {
    const idea = record({ kind: 'plan', planStatus: 'idea', summary: 'Inspect a cluster', evidence: [] });
    const trial = record({ kind: 'trial', summary: 'Try a depth view', related: [idea.id],
      details: 'Layered markers remained distinguishable when rotated.',
      evidence: [{ label: 'Prototype', url: './src/depth.html' }] });
    const previous = record({ summary: 'Keep the flat view', evidence: [] });
    const selection = { summary: 'Adopt depth', adopts: [trial.id], supersedes: [previous.id], related: [idea.id], evidence: [] };
    const decision = record(selection);
    expect(record(selection)).toEqual(decision);
    expect(() => record({ ...selection, details: 'Different content on retry.' })).toThrow(/different content/);
    const progress = recordDirectProjectDecision(root, { ...source, messageId: 'human-progress' }, { kind: 'plan', planStatus: 'in_progress', summary: 'Inspect a cluster',
      details: 'Depth prototype selected. Camera controls remain.',
      related: [decision.id], supersedes: [idea.id], evidence: [] });
    const linked = readDirectProjectDecisions(root, source.projectId, { relatedTo: idea.id, limit: 50 });
    expect(linked.map(entry => entry.id)).toEqual(expect.arrayContaining([trial.id, decision.id, progress.id]));
    expect(readDirectProjectDecisions(root, source.projectId, { recordId: trial.id })).toEqual([trial]);
    expect(readDirectProjectDecisions(root, 'another-project', {})).toEqual([]);
    expect(readDirectProjectDecisions(root, source.projectId, { query: 'CAMERA', kind: 'plan' })).toEqual([progress]);
    const all = readDirectProjectDecisions(root, source.projectId, { limit: 50 });
    const { agentRegistry, organization, formations } = executionKernel.createFoundationOrganizationV3Bundle({ createdAt: '2026-09-01T00:00:00.000Z' });
    const projected = projectSnapshotFromDocuments({ rootPath: root, projectId: source.projectId,
      documents: { agents: agentRegistry, organization, formations, tasks: { tasks: [] }, projectActivities: all } });
    expect(projected.projectMap?.activities.find(entry => entry.id === decision.id)).toMatchObject({
      adopts: [trial.id], related: [idea.id], supersedes: [previous.id], source: source.messageId,
    });
    expect(projected.projectMap?.activities.find(entry => entry.id === progress.id)).toMatchObject({
      planStatus: 'in_progress', details: 'Depth prototype selected. Camera controls remain.',
    });
    expect(() => record({ kind: 'plan', planStatus: 'verified', summary: 'Unverified claim', evidence: [] })).toThrow(/evidence_required/);
    expect(() => record({ summary: 'Missing target', related: ['unknown'], evidence: [] })).toThrow(/predecessor_unknown/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('requires an explicit recipient and authorizes existing work separately', () => {
  const root = mkdtempSync(join(tmpdir(), 'orquesta-decision-sharing-'));
  const specialist = 'p3-specialist-123456789abc-1';
  const record = (humanText: string, kind = 'decision', agentId: ConversationRoleId = specialist) => recordDirectProjectDecision(root,
    { projectId: 'map', agentId, threadId: 'thread', turnId: 'turn', messageId: humanText, humanText },
    { kind, ...(kind === 'plan' ? { planStatus: 'idea' } : {}), summary: '3D案を採用', evidence: [] });
  try {
    const shareOnly = '進行中の背景制作は3D案を採用。統括者に共有して。';
    expect(record(shareOnly).coordinator_delivery).toEqual({ quote: shareOnly, ongoing_work: false });
    const shareWithWork = '3D案を採用。統括者に共有して。背景制作にも反映して。';
    expect(record(shareWithWork).coordinator_delivery).toEqual({ quote: shareWithWork, ongoing_work: true });
    expect(record('今の背景制作にも伝えてみたらどう？').coordinator_delivery).toBeUndefined();
    expect(record('統括者に伝えなくていいので、記録だけにしてください。').coordinator_delivery).toBeUndefined();
    expect(record('統括者に共有して。', 'plan').coordinator_delivery).toBeUndefined();
    expect(record('統括者に共有して。', 'decision', 'p3-coordinator').coordinator_delivery).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

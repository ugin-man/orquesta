import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import { readAssistantProject } from './assistant-project-read';

test('project reader allows other specialists context and pages long UTF-8 text', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'p3-read-test-'));
  await mkdir(path.join(root, 'other-specialist'));
  await writeFile(path.join(root, 'other-specialist', 'MEMORY.md'), '知見'.repeat(12000), 'utf8');
  const listing = await readAssistantProject(root, { path: '.', offset: 0 });
  expect(listing.entries).toEqual([{ name: 'other-specialist', kind: 'directory' }]);
  const first = await readAssistantProject(root, { path: 'other-specialist/MEMORY.md', offset: 0 });
  expect(first.text).toHaveLength(16000);
  expect(first.nextOffset).toBe(16000);
  const second = await readAssistantProject(root, { path: 'other-specialist/MEMORY.md', offset: first.nextOffset });
  expect(second.text).toHaveLength(8000);
  expect(second.nextOffset).toBeNull();
});

test('project reader rejects traversal, external junctions and binary content', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'p3-read-boundary-'));
  const other = await mkdtemp(path.join(tmpdir(), 'p3-read-external-'));
  await writeFile(path.join(other, 'private.txt'), 'outside');
  await symlink(other, path.join(root, 'external'), 'junction');
  await writeFile(path.join(root, 'binary'), Buffer.from([0, 1, 2]));
  await expect(readAssistantProject(root, { path: other, offset: 0 })).rejects.toThrow('outside_selected_project');
  await expect(readAssistantProject(root, { path: 'external/private.txt', offset: 0 })).rejects.toThrow('outside_selected_project');
  await expect(readAssistantProject(root, { path: 'binary', offset: 0 })).rejects.toThrow('project_read_binary');
});

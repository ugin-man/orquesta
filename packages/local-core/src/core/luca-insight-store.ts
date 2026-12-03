import { createHash, randomUUID } from 'node:crypto';
import { open, rename, unlink, writeFile } from 'node:fs/promises';
import { isLucaInsightPath, parseLucaProjectInsight, type LucaProjectInsight } from '../contracts/luca-project-insight';
import { canonicalProjectRoot, projectStorageFileBoundary, projectStorageIdentitySegment } from './project-storage-layout';

export interface LucaInsightCheckpoint {
  recordKeys: string[];
  files?: string[];
  seen: string[];
  current?: LucaProjectInsight;
}

const MAX_BYTES = 16 * 1024 * 1024;
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

export class LucaInsightStore {
  constructor(private readonly rootPath: string, private readonly projectId: string) {}

  get #file(): string {
    return `project/derived/luca-insights/${projectStorageIdentitySegment(this.projectId)}.json`;
  }

  #identity(root: string): string {
    return createHash('sha256').update(JSON.stringify([root, this.projectId])).digest('hex');
  }

  async read(): Promise<LucaInsightCheckpoint | undefined> {
    try {
      const root = await canonicalProjectRoot(this.rootPath);
      const file = await projectStorageFileBoundary(root, this.#file);
      if (!file.exists) return undefined;
      const handle = await open(file.filePath, 'r');
      try {
        if ((await handle.stat()).size > MAX_BYTES) return undefined;
        const data = JSON.parse(await handle.readFile('utf8'));
        if (data?.version !== 1 || data.identity !== this.#identity(root)
          || !Array.isArray(data.recordKeys) || !data.recordKeys.every(isDigest)
          || !Array.isArray(data.seen) || !data.seen.every(isDigest)
          || (data.files !== undefined && (!Array.isArray(data.files) || !data.files.every(isLucaInsightPath)))) return undefined;
        return {
          recordKeys: data.recordKeys, files: data.files, seen: data.seen,
          current: parseLucaProjectInsight(data.current),
        };
      } finally {
        await handle.close();
      }
    } catch {
      // An unavailable or obsolete checkpoint seeds a fresh observation baseline.
      return undefined;
    }
  }

  async write(checkpoint: LucaInsightCheckpoint): Promise<void> {
    const root = await canonicalProjectRoot(this.rootPath);
    const bytes = JSON.stringify({ version: 1, identity: this.#identity(root), ...checkpoint });
    if (Buffer.byteLength(bytes) > MAX_BYTES) return;
    const file = await projectStorageFileBoundary(root, this.#file, { createParent: true });
    const temporary = file.filePath + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      await projectStorageFileBoundary(root, this.#file);
      await rename(temporary, file.filePath);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }
}

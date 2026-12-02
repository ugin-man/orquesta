import { watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { isGeneratedDirectoryName } from '@orquesta/project-structure/src/project-file-inventory.js';
import type { OrquestaUiSnapshot, ProjectMapUiSnapshot } from '../contracts/orquesta-ui';
import { readRepositorySnapshot } from './repository-reader';
import { LucaProjectInsights } from './luca-project-insights';

type SkillCatalog = NonNullable<OrquestaUiSnapshot['availableComposerCapabilities']>;
type SkillCatalogRead = (rootPath: string, projectId: string, agentId: string | null) => Promise<{
  capabilities: SkillCatalog;
  threadId?: string;
}>;
type FileInventory = Pick<ProjectMapUiSnapshot, 'files' | 'filesSource' | 'filesPartial' | 'testFiles'>;

interface CloseableWatcher {
  close(): void;
}

interface WatchOptions {
  recursive?: boolean;
}

export interface RepositoryRuntimeOptions {
  readSnapshot?: (rootPath: string, projectId?: string) => Promise<OrquestaUiSnapshot>;
  watchDirectory?: (
    directory: string,
    onChange: (changedPath?: string, event?: 'rename' | 'change') => void,
    onError: (error: Error) => void,
    options?: WatchOptions
  ) => CloseableWatcher;
  debounceMs?: number;
  readAvailableSkills?: SkillCatalogRead;
  enrichSkills?: (rootPath: string, catalog: SkillCatalog, signal: AbortSignal) => AsyncIterable<SkillCatalog>;
  readProjectFiles?: (rootPath: string, signal: AbortSignal) => Promise<FileInventory>;
  inferProjectInsight?: ConstructorParameters<typeof LucaProjectInsights>[0];
}

function defaultWatchDirectory(
  directory: string,
  onChange: (changedPath?: string, event?: 'rename' | 'change') => void,
  onError: (error: Error) => void,
  options: WatchOptions = {}
): FSWatcher {
  const watcher = watch(directory, { persistent: false, recursive: options.recursive ?? false }, (event, filename) => {
    onChange(filename === null ? undefined : String(filename), event);
  });
  watcher.on('error', onError);
  return watcher;
}

function offlineSnapshot(snapshot: OrquestaUiSnapshot, reason: string): OrquestaUiSnapshot {
  return {
    ...structuredClone(snapshot),
    project: {
      ...snapshot.project,
      status: 'offline',
      repositoryDisplayState: 'offline',
      provenWorkingAgentCount: 0,
      connectionLabel: `State read failed · ${reason.slice(0, 160)}`
    },
    agents: snapshot.agents.map((agent) => ({
      ...agent,
      status: agent.status === 'standby' ? 'standby' : 'stale',
      statusEvidence: agent.status === 'standby' ? agent.statusEvidence : 'unknown'
    }))
  };
}

function visibleSnapshot(snapshot: OrquestaUiSnapshot): OrquestaUiSnapshot {
  const map = snapshot.projectMap;
  if (!map?.activities.length) return structuredClone(snapshot);
  // Leave room in the native snapshot frame for the rest of the workspace.
  const maxActivityBytes = 1_048_576;
  const cited = new Set(snapshot.projectInsight?.evidence.flatMap(ref => ref.kind === 'record' ? [ref.recordId] : []));
  const selected = new Set<number>();
  let bytes = 0;
  for (const [index, entry] of map.activities.entries()) {
    if (cited.has(entry.id)) {
      selected.add(index);
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
    }
  }
  for (let index = map.activities.length - 1; index >= 0 && selected.size < 4_096; index -= 1) {
    if (selected.has(index)) continue;
    bytes += Buffer.byteLength(JSON.stringify(map.activities[index])) + 1;
    if (bytes > maxActivityBytes) break;
    selected.add(index);
  }
  if (selected.size === map.activities.length) return structuredClone(snapshot);
  const activities = [...selected].sort((left, right) => left - right).map(index => map.activities[index]);
  return structuredClone({ ...snapshot, projectMap: { ...map, activities, activitiesPartial: true } });
}

export class RepositoryRuntime {
  readonly #readSnapshot: (rootPath: string, projectId?: string) => Promise<OrquestaUiSnapshot>;
  readonly #watchDirectory: NonNullable<RepositoryRuntimeOptions['watchDirectory']>;
  readonly #debounceMs: number;
  readonly #listeners = new Set<(snapshot: OrquestaUiSnapshot) => void>();
  readonly #readAvailableSkills?: SkillCatalogRead;
  readonly #enrichSkills?: RepositoryRuntimeOptions['enrichSkills'];
  #skillAbort?: AbortController;
  #catalogKey?: string;
  #initialized = false;
  #snapshot: OrquestaUiSnapshot | null = null;
  #projectId: string | null = null;
  #rootPath: string | null = null;
  #watchers: CloseableWatcher[] = [];
  #refreshTimer: ReturnType<typeof setTimeout> | null = null;
  #watchGeneration = 0;
  readonly #activeRefreshes = new Set<Promise<OrquestaUiSnapshot>>();
  #skills: SkillCatalog | undefined;
  #skillRequest = 0;
  #catalogAgentId: string | null = null;
  #catalogConversation: OrquestaUiSnapshot['composerCapabilityConversation'];
  #catalogThreadId?: string;
  #mcpRefreshTimer?: ReturnType<typeof setTimeout>;
  readonly #readProjectFiles?: RepositoryRuntimeOptions['readProjectFiles'];
  #inventory: FileInventory | null = null;
  #inventoryWatcher: CloseableWatcher | null = null;
  #inventoryAbort: AbortController | null = null;
  #inventoryTimer: ReturnType<typeof setTimeout> | null = null;
  #rescanRequested = false;
  readonly #insights?: LucaProjectInsights;

  constructor(options: RepositoryRuntimeOptions = {}) {
    this.#readSnapshot = options.readSnapshot ?? ((rootPath, projectId) => readRepositorySnapshot(rootPath, { projectId }));
    this.#watchDirectory = options.watchDirectory ?? defaultWatchDirectory;
    this.#debounceMs = options.debounceMs ?? 180;
    this.#readAvailableSkills = options.readAvailableSkills;
    this.#enrichSkills = options.enrichSkills;
    this.#readProjectFiles = options.readProjectFiles;
    if (options.inferProjectInsight) {
      this.#insights = new LucaProjectInsights(options.inferProjectInsight, () => this.#emit());
    }
  }

  setInsightProviderConnected(connected: boolean): void {
    this.#insights?.setConnected(connected);
  }

  subscribe(listener: (snapshot: OrquestaUiSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async select(input: { projectId: string; rootPath: string }): Promise<OrquestaUiSnapshot> {
    const watchGeneration = ++this.#watchGeneration;
    this.#insights?.reset();
    this.#resetSkills();
    this.#resetInventory();
    this.#closeWatchers();
    this.#clearRefreshTimer();
    this.#projectId = input.projectId;
    this.#rootPath = input.rootPath;
    this.#skills = undefined;
    const next = await this.#projectSnapshot(input.rootPath, input.projectId);
    if (watchGeneration !== this.#watchGeneration) throw new Error('repository_selection_superseded');
    if (next.project.id !== input.projectId) throw new Error('repository_project_identity_mismatch');
    const rootPath = next.project.rootPathLabel ?? input.rootPath;
    if (this.#insights && next.agents.some(agent => agent.id === 'orquesta-admin')) {
      await this.#insights.restore(rootPath, input.projectId);
      if (watchGeneration !== this.#watchGeneration) throw new Error('repository_selection_superseded');
    }
    this.#projectId = input.projectId;
    this.#snapshot = structuredClone(next);
    this.#initialized = true;
    this.#projectInsight();
    this.#rootPath = rootPath;
    if (this.#startWatching(this.#rootPath, watchGeneration)) {
      this.#snapshot.project.repositoryDisplayState = 'watching';
    }
    void this.refreshAvailableSkills();
    this.#watchProjectFiles(this.#rootPath, watchGeneration);
    this.scheduleProjectFiles(0);
    return this.getSnapshot();
  }

  selectUninitialized(input: { projectId: string; rootPath: string }): OrquestaUiSnapshot {
    this.#watchGeneration += 1;
    this.#insights?.reset();
    this.#resetSkills();
    this.#resetInventory();
    this.#skills = undefined;
    this.#closeWatchers();
    this.#clearRefreshTimer();
    this.#projectId = input.projectId;
    this.#rootPath = input.rootPath;
    this.#snapshot = {
      project: {
        id: input.projectId,
        title: path.basename(input.rootPath) || input.rootPath,
        rootPathLabel: input.rootPath,
        status: 'ready',
        connectionLabel: 'Folder selected · project bootstrap is available',
        isDemoData: false,
        repositoryDisplayState: 'snapshot',
        lastSyncedAt: null,
        currentPhaseId: null,
        agentCount: 0,
        provenWorkingAgentCount: 0,
        summary: 'This folder has no Orquesta state yet.',
        nextMilestone: null
      },
      participants: [],
      agents: [],
      tasks: [],
      attention: [],
      failures: [],
      phases: [],
      recentEvents: [],
      inspectionTemplates: [],
      inspectionRuns: []
    };
    this.#watchProjectFiles(input.rootPath, this.#watchGeneration);
    this.scheduleProjectFiles(0);
    return structuredClone(this.#snapshot);
  }

  scheduleProjectFiles(delay = 180): void {
    if (!this.#readProjectFiles || !this.#snapshot || !this.#rootPath) return;
    if (this.#inventoryAbort) { this.#rescanRequested = true; return; }
    if (this.#inventoryTimer) return;
    this.#inventoryTimer = setTimeout(() => { this.#inventoryTimer = null; void this.#scanFiles(); }, delay);
    this.#inventoryTimer.unref?.();
  }

  async #scanFiles(): Promise<void> {
    if (!this.#readProjectFiles || !this.#rootPath || !this.#snapshot) return;
    const controller = new AbortController();
    this.#inventoryAbort = controller;
    try {
      const inventory = await this.#readProjectFiles(this.#rootPath, controller.signal);
      if (controller.signal.aborted || !this.#snapshot) return;
      const previous = this.#inventory;
      if (previous && previous.filesPartial === inventory.filesPartial &&
          previous.testFiles?.count === inventory.testFiles?.count && previous.files.length === inventory.files.length &&
          previous.files.every((file, index) => file.path === inventory.files[index].path && file.kind === inventory.files[index].kind)) return;
      this.#inventory = { ...inventory, filesSource: 'filesystem' };
      this.#snapshot.projectMap = { activities: [], ...this.#snapshot.projectMap, ...this.#inventory };
      this.#emit();
    } catch {
      if (!controller.signal.aborted && this.#snapshot) {
        const map = this.#snapshot.projectMap;
        this.#inventory = { files: map?.files ?? [], filesSource: map?.filesSource, filesPartial: true, testFiles: null };
        this.#snapshot.projectMap = { activities: [], ...map, ...this.#inventory };
        this.#emit();
      }
    } finally {
      if (controller === this.#inventoryAbort) {
        this.#inventoryAbort = null;
        if (this.#rescanRequested) { this.#rescanRequested = false; this.scheduleProjectFiles(); }
      }
    }
  }

  #resetInventory(): void {
    this.#inventoryAbort?.abort();
    this.#inventoryAbort = null;
    if (this.#inventoryTimer) clearTimeout(this.#inventoryTimer);
    this.#inventoryTimer = null;
    this.#rescanRequested = false;
    this.#inventory = null;
  }

  getSnapshot(): OrquestaUiSnapshot {
    if (!this.#snapshot) throw new Error('No Orquesta repository is selected');
    return visibleSnapshot(this.#snapshot);
  }

  scheduleComposerMcpRefresh(threadId: string): void {
    if (this.#catalogThreadId !== threadId) return;
    if (this.#catalogConversation && this.#snapshot) {
      if (this.#catalogConversation.agentId === this.#catalogAgentId) this.#skillRequest += 1;
      this.#catalogConversation = undefined;
      this.#snapshot.composerCapabilityConversation = undefined;
      this.#catalogKey = undefined;
      this.#emit();
    }
    clearTimeout(this.#mcpRefreshTimer);
    this.#mcpRefreshTimer = setTimeout(() => {
      this.#mcpRefreshTimer = undefined;
      if (this.#catalogThreadId === threadId) void this.refreshAvailableSkills();
    }, this.#debounceMs).unref();
  }

  async refreshAvailableSkills(connected = true, agentId = this.#catalogAgentId): Promise<void> {
    const request = ++this.#skillRequest;
    if (!this.#readAvailableSkills || !this.#rootPath || !this.#snapshot || this.#snapshot.project.id !== this.#projectId) return;
    this.#catalogAgentId = agentId;
    const generation = this.#watchGeneration;
    const rootPath = this.#rootPath;
    const projectId = this.#snapshot.project.id;
    let skills: SkillCatalog | undefined;
    let threadId: string | undefined;
    try {
      if (connected) {
        ({ capabilities: skills, threadId } = await this.#readAvailableSkills(rootPath, projectId, agentId));
      }
    } catch {
      // Continue showing the project when the provider cannot report its skills.
    }
    if (request !== this.#skillRequest || generation !== this.#watchGeneration || rootPath !== this.#rootPath || !this.#snapshot) return;
    const conversation = agentId && threadId ? { agentId, threadId } : undefined;
    const key = skills && JSON.stringify([conversation,
      skills.map(({ id, kind, name, description, externalAppsReady, mcpStatus }) =>
        [id, kind, name, description, externalAppsReady, mcpStatus])]);
    if (skills && key === this.#catalogKey) return;
    this.#skillAbort?.abort();
    this.#skillAbort = undefined;
    this.#catalogKey = key;
    this.#skills = skills;
    this.#catalogConversation = conversation;
    this.#catalogThreadId = threadId;
    this.#snapshot.availableComposerCapabilities = skills;
    this.#snapshot.composerCapabilityConversation = conversation;
    this.#emit();
    if (skills?.length && this.#initialized && this.#enrichSkills) {
      const controller = new AbortController();
      this.#skillAbort = controller;
      void this.#publishSkillCues(rootPath, skills, controller);
    }
  }

  async #publishSkillCues(rootPath: string, catalog: SkillCatalog, controller: AbortController): Promise<void> {
    try {
      for await (const enhanced of this.#enrichSkills!(rootPath, catalog, controller.signal)) {
        if (controller.signal.aborted || !this.#snapshot) return;
        this.#skills = enhanced;
        this.#snapshot.availableComposerCapabilities = enhanced;
        this.#emit();
      }
    } catch {
      // The installed catalog remains usable while background inference is unavailable.
    } finally {
      if (this.#skillAbort === controller) this.#skillAbort = undefined;
    }
  }

  #resetSkills(): void {
    this.#initialized = false;
    this.#skillAbort?.abort();
    this.#skillAbort = undefined;
    this.#catalogKey = undefined;
    this.#catalogAgentId = null;
    this.#catalogConversation = undefined;
    this.#catalogThreadId = undefined;
    clearTimeout(this.#mcpRefreshTimer);
    this.#mcpRefreshTimer = undefined;
    this.#skills = undefined;
  }

  async refresh(): Promise<OrquestaUiSnapshot> {
    const refresh = (async () => {
      if (!this.#rootPath || !this.#snapshot) throw new Error('No Orquesta repository is selected');
      const generation = this.#watchGeneration;
      const current = this.#snapshot;
      let next: OrquestaUiSnapshot;
      try {
        next = await this.#projectSnapshot(this.#rootPath, this.#projectId);
        if (this.#watchers.length) next.project.repositoryDisplayState = 'watching';
      } catch (error) {
        next = offlineSnapshot(current, error instanceof Error ? error.message : String(error));
      }
      if (generation !== this.#watchGeneration) return visibleSnapshot(this.#snapshot ?? current);
      this.#snapshot = next;
      if (this.#inventory) this.#snapshot.projectMap = { activities: [], ...next.projectMap, ...this.#inventory };
      this.#snapshot.availableComposerCapabilities = this.#skills;
      this.#snapshot.composerCapabilityConversation = this.#catalogConversation;
      this.#emit();
      return this.getSnapshot();
    })();
    this.#activeRefreshes.add(refresh);
    try {
      return await refresh;
    } finally {
      this.#activeRefreshes.delete(refresh);
    }
  }

  async stop({ keepSubscriptions = false } = {}): Promise<void> {
    this.#watchGeneration += 1;
    this.#insights?.reset();
    this.#resetSkills();
    this.#resetInventory();
    this.#clearRefreshTimer();
    this.#closeWatchers();
    await Promise.allSettled([
      ...this.#activeRefreshes,
      this.#insights?.flush()
    ]);
    if (!keepSubscriptions) this.#listeners.clear();
    this.#projectId = null;
    this.#rootPath = null;
    this.#snapshot = null;
    this.#skills = undefined;
  }

  #watchProjectFiles(rootPath: string, generation: number): void {
    if (!this.#readProjectFiles || (process.platform !== 'win32' && process.platform !== 'darwin')) return;
    try {
      this.#inventoryWatcher = this.#watchDirectory(rootPath, (changedPath, event) => {
        if (generation !== this.#watchGeneration || (changedPath && event === 'change')) return;
        const parents = changedPath?.split(/[\\/]/u).slice(0, -1) ?? [];
        if (!parents.some(isGeneratedDirectoryName)) this.scheduleProjectFiles(this.#debounceMs);
      }, () => {
        if (generation !== this.#watchGeneration) return;
        this.#inventoryWatcher?.close();
        this.#inventoryWatcher = null;
        this.scheduleProjectFiles();
      }, { recursive: true });
    } catch {
      // Network volumes can lack notifications. Map opens and completed turns still refresh the inventory.
    }
  }

  #startWatching(rootPath: string, watchGeneration: number): boolean {
    try {
      this.#watchers.push(this.#watchDirectory(
        path.join(rootPath, '.orquesta'),
        (changedPath) => {
          if (watchGeneration === this.#watchGeneration) this.#scheduleRefresh(changedPath);
        },
        (error) => this.#handleWatchError(error, watchGeneration),
        { recursive: true }
      ));
    } catch {
      // A project without canonical Orquesta state remains a point-in-time snapshot.
    }
    return this.#watchers.length > 0;
  }

  #handleWatchError(error: Error, watchGeneration: number): void {
    if (!this.#snapshot || watchGeneration !== this.#watchGeneration) return;
    this.#watchGeneration += 1;
    this.#closeWatchers();
    if (this.#rootPath) this.#watchProjectFiles(this.#rootPath, this.#watchGeneration);
    this.#snapshot = structuredClone(this.#snapshot);
    this.#snapshot.project.repositoryDisplayState = 'snapshot';
    this.#snapshot.project.connectionLabel = `Watcher stopped · ${error.message.slice(0, 160)}`;
    this.#emit();
  }

  async #projectSnapshot(rootPath: string, projectId?: string | null): Promise<OrquestaUiSnapshot> {
    return this.#readSnapshot(rootPath, projectId ?? undefined);
  }

  #scheduleRefresh(changedPath?: string): void {
    void changedPath;
    this.#clearRefreshTimer();
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = null;
      void this.refresh();
    }, this.#debounceMs);
  }

  #clearRefreshTimer(): void {
    if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
    this.#refreshTimer = null;
  }

  #closeWatchers(): void {
    for (const watcher of this.#watchers) watcher.close();
    this.#watchers = [];
    this.#inventoryWatcher?.close();
    this.#inventoryWatcher = null;
  }

  #projectInsight(): void {
    if (!this.#insights || !this.#snapshot) return;
    const available = this.#initialized && this.#snapshot.project.status !== 'offline'
      && this.#snapshot.agents.some(agent => agent.id === 'orquesta-admin');
    this.#insights.observe(available ? this.#snapshot.projectMap : undefined);
    this.#snapshot.projectInsight = this.#insights.current;
  }

  #emit(): void {
    if (!this.#snapshot) return;
    this.#projectInsight();
    for (const listener of this.#listeners) listener(visibleSnapshot(this.#snapshot));
  }

}

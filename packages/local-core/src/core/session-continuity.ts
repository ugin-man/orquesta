import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { SessionBindingStateV1, SessionBindingV1 } from '@orquesta/contracts';
import { readRuntimeBindingEvidence } from './runtime-binding-store';
import { SessionBindingStore, type SessionBindingMutationResult } from './session-binding-store';

const COMPACTION_LIMIT = 15;
const TURN_PAGE_SIZE = 16;
const CHECKPOINT_LIMIT = 12_000;
const CONTINUITY_TIMEOUT_MS = 130_000;
const INTERNAL_CORRELATION = 'orquesta-session-continuity:';
const MARKER = /^<orquesta_session_continuity version="1" phase="(checkpoint|handoff)" key="[a-f0-9]{64}"\/>$/u;

type Row = Record<string, unknown>;
type Scope = { rootPath: string; projectId: string };
type BoundOwner = SessionBindingV1 & { thread_id: string; runtime_authority_id: string };
type Phase = 'checkpoint' | 'handoff';

interface Provider {
  status(threadId: string): Promise<string>;
  turns(threadId: string, cursor: string | null, limit: number): Promise<{ turns: Row[]; next: string | null }>;
  create(): Promise<string>;
  start(threadId: string, text: string, correlationId: string): Promise<string>;
  release(threadId: string): Promise<void>;
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter((item): item is Row => Boolean(item && typeof item === 'object')) : [];
}

function firstUserText(turn: Row): string | null {
  const user = rows(turn.items).find(item => item.type === 'userMessage');
  const text = rows(user?.content).find(item => item.type === 'text')?.text;
  return typeof text === 'string' ? text : null;
}

export function isContinuityTurn(turn: Row): boolean {
  return MARKER.test(firstUserText(turn)?.split('\n', 1)[0] ?? '');
}

export function isContinuityEvent(correlationId: string | null): boolean {
  return correlationId?.startsWith(INTERNAL_CORRELATION) ?? false;
}

function marker(phase: Phase, key: string): string {
  return `<orquesta_session_continuity version="1" phase="${phase}" key="${key}"/>`;
}

function completedText(turn: Row): string | null {
  const messages = rows(turn.items).filter(item => item.type === 'agentMessage'
    && typeof item.text === 'string' && item.phase !== 'commentary');
  const final = messages.findLast(item => item.phase === 'final_answer') ?? messages.at(-1);
  return typeof final?.text === 'string' ? final.text.trim() : null;
}

function after(...timestamps: string[]): string {
  return new Date(Math.max(Date.now(), ...timestamps.map(timestamp => Date.parse(timestamp) + 1))).toISOString();
}

export class SessionContinuity {
  private readonly bindings = new SessionBindingStore({
    verifyRuntimeAuthority: async ({ rootPath, projectId, runtimeAuthorityId }) => {
      const runtime = await readRuntimeBindingEvidence(rootPath);
      if (runtime?.binding.project_id !== projectId || runtime.binding.runtime_authority_id !== runtimeAuthorityId) {
        throw new Error('session_continuity_runtime_authority_changed');
      }
    }
  });
  private readonly sends = new Map<string, Promise<unknown>>();
  private readonly observations = new Map<string, { head: string; count: number }>();

  serialize<T>(input: Scope & { targetAgentId: string }, send: (timeout: AbortSignal) => Promise<T>): Promise<T> {
    const key = JSON.stringify([input.rootPath, input.projectId, input.targetAgentId]);
    const timeout = AbortSignal.timeout(CONTINUITY_TIMEOUT_MS);
    const next = (this.sends.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => send(timeout));
    this.sends.set(key, next);
    return next.finally(() => {
      if (this.sends.get(key) === next) this.sends.delete(key);
    });
  }

  private async state(scope: Scope): Promise<SessionBindingStateV1> {
    const current = await this.bindings.read(scope.rootPath, scope.projectId);
    if (current.status !== 'ready') throw new Error('session_continuity_binding_state_unavailable');
    return current.state;
  }

  private async mutate(
    scope: Scope,
    apply: (revision: number) => Promise<SessionBindingMutationResult>
  ): Promise<SessionBindingStateV1> {
    // Different agents may change the same project binding file. Each
    // transition still uses the store's revision and identity checks.
    for (;;) {
      const state = await this.state(scope);
      try {
        return (await apply(state.revision)).state;
      } catch (error) {
        if ((error as { code?: string }).code !== 'SESSION_BINDING_REVISION_CONFLICT') throw error;
      }
    }
  }

  private async idle(provider: Provider, threadId: string, signal: AbortSignal): Promise<'idle' | 'notLoaded'> {
    for (;;) {
      signal.throwIfAborted();
      const status = await provider.status(threadId);
      if (status === 'idle' || status === 'notLoaded') return status;
      if (status !== 'active') throw new Error('session_continuity_thread_status_unavailable');
      await delay(350, undefined, { signal });
    }
  }

  private async compactions(provider: Provider, threadId: string, signal: AbortSignal): Promise<number> {
    // App Server's full history view materializes completed items from the
    // rollout. Starts and legacy stream aliases are not counted. After a
    // restart we rebuild from the same durable history.
    const previous = this.observations.get(threadId);
    const seen = new Set<string>();
    let cacheable = true;
    const cursors = new Set<string>();
    let head: string | undefined;
    let cursor: string | null = null;
    let count = 0;
    do {
      signal.throwIfAborted();
      const page = await provider.turns(threadId, cursor, TURN_PAGE_SIZE);
      for (const turn of page.turns) {
        const turnId = String(turn.id);
        head ??= turnId;
        if (turn.status === 'inProgress') cacheable = false;
        if (previous?.head === turnId) {
          count += previous.count;
          if (cacheable) this.observations.set(threadId, { head, count });
          return count;
        }
        for (const item of rows(turn.items)) {
          if (item.type === 'contextCompaction') seen.add(JSON.stringify([turn.id, item.id]));
        }
        count = seen.size;
        if (count >= COMPACTION_LIMIT) return count;
      }
      cursor = page.next;
      if (cursor && cursors.has(cursor)) throw new Error('session_continuity_history_cursor_repeated');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if (head && cacheable) this.observations.set(threadId, { head, count });
    return count;
  }

  private async internalTurn(
    provider: Provider, threadId: string, phase: Phase, key: string, body: string, signal: AbortSignal
  ): Promise<{ id: string; text: string }> {
    const tag = marker(phase, key);
    const latest = async (id?: string) => {
      const { turns } = await provider.turns(threadId, null, TURN_PAGE_SIZE);
      return turns.find(turn => (id === undefined || turn.id === id)
        && firstUserText(turn)?.startsWith(tag + '\n'));
    };
    const outcome = (turn: Row) => {
      const text = completedText(turn);
      if (turn.status !== 'completed' || !text
        || (phase === 'handoff' && text !== 'ORQUESTA_HANDOFF_ACCEPTED')) {
        throw new Error(`session_continuity_${phase}_incomplete`);
      }
      return { id: String(turn.id), text: text.slice(0, CHECKPOINT_LIMIT) };
    };
    let status = await this.idle(provider, threadId, signal);
    let prior = await latest();
    while (prior?.status === 'inProgress' && status !== 'notLoaded') {
      await delay(350, undefined, { signal });
      status = await this.idle(provider, threadId, signal);
      prior = await latest();
    }
    if (prior?.status === 'completed') {
      // A valid completed handoff is reusable after any interruption between
      // the provider response and the binding mutation.
      try { return outcome(prior); } catch { /* Safe to retry a text-only turn. */ }
    }
    signal.throwIfAborted();
    const id = await provider.start(threadId, `${tag}\n${body}`, `${INTERNAL_CORRELATION}${phase}:${key}`);
    for (;;) {
      signal.throwIfAborted();
      const turn = await latest(id);
      if (turn && turn.status !== 'inProgress') return outcome(turn);
      await delay(350, undefined, { signal });
    }
  }

  async route(
    input: Scope & { targetAgentId: string; threadId: string; pinned: boolean },
    provider: Provider,
    signal: AbortSignal
  ): Promise<{ threadId: string; attachmentToolState?: 'supported' | 'unsupported' }> {
    const { rootPath, projectId, targetAgentId } = input;
    const scope = { rootPath, projectId };
    let state = await this.state(scope);
    const runtime = await readRuntimeBindingEvidence(rootPath);
    const selected = state.sessions.find(row => row.agent_id === targetAgentId && row.ownership_status === 'owner');
    if (!selected?.thread_id || !selected.runtime_authority_id || selected.session_kind !== 'persistent_agent'
      || selected.handoff_status !== 'accepted' || selected.binding_status !== 'bound'
      || runtime?.binding.project_id !== projectId || selected.runtime_authority_id !== runtime.binding.runtime_authority_id
      || selected.visibility !== (runtime.binding.mode === 'codex_hosted' ? 'codex_task' : 'desktop_only')) {
      throw new Error('session_continuity_owner_unavailable');
    }
    const owner = selected as BoundOwner;
    // A durable thread_ready receipt already commits the delivery to a
    // generation. A never-started receipt on a retired thread is a known
    // pre-dispatch failure rather than an opportunity to replay it there.
    if (input.pinned && (owner.thread_id !== input.threadId || owner.rotation_state !== 'active')) {
      throw new Error('session_continuity_previous_generation');
    }
    await this.idle(provider, owner.thread_id, signal);
    if (input.pinned || (owner.rotation_state === 'active'
      && await this.compactions(provider, owner.thread_id, signal) < COMPACTION_LIMIT)) {
      return { threadId: owner.thread_id, attachmentToolState: owner.attachment_tool_state };
    }

    const key = createHash('sha256').update(JSON.stringify([
      projectId, owner.runtime_authority_id, owner.session_id, owner.session_generation
    ])).digest('hex');
    const nextId = `session-continuity:${key}`;
    const transitions = ['active', 'rotation_preparing', 'rotation_pending', 'draining', 'checkpointed'] as const;
    let current = owner;
    const advance = async (to: 'rotation_preparing' | 'rotation_pending' | 'draining' | 'checkpointed') => {
      state = await this.mutate(scope, expectedRevision => this.bindings.transitionOwnerRotation({
        ...scope, expectedRevision, sessionId: owner.session_id, to, changedAt: after(current.updated_at)
      }));
      current = state.sessions.find(row => row.session_id === owner.session_id) as BoundOwner;
    };
    if (current.rotation_state === 'active') await advance('rotation_preparing');

    let candidate = state.sessions.find(row => row.session_id === nextId);
    if (!candidate || candidate.rotation_state === 'successor_warming') {
      const checkpoint = await this.internalTurn(provider, owner.thread_id, 'checkpoint', key,
        `Write a concise handoff for the next session of the same Orquesta agent (${targetAgentId}). Use existing context only. Do not use tools, modify files, initiate work, or answer an earlier request. Preserve the agent's role, standing user instructions and preferences (including changes or revocations), decisions, active assignments and their IDs, work already completed, verification, blockers, and the next safe step. Distinguish evidence and suggestions from user directives. Refer to canonical project files and artifacts by path. Do not reproduce the conversation, include credentials, or invent missing facts. Keep the handoff under 10,000 characters.`, signal);
      await this.idle(provider, owner.thread_id, signal);
      // Keep new work on hold once the old session has produced a checkpoint.
      if (current.rotation_state === 'rotation_required') await advance('draining');
      while (current.rotation_state !== 'checkpointed') {
        const next = transitions[transitions.indexOf(current.rotation_state as typeof transitions[number]) + 1];
        if (!next || next === 'active') throw new Error('session_continuity_unexpected_rotation_state');
        await advance(next);
      }
      signal.throwIfAborted();
      if (!candidate) {
        const successorThreadId = await provider.create();
        state = await this.mutate(scope, expectedRevision => this.bindings.stageRotationCandidate({
          ...scope, expectedRevision, predecessorSessionId: owner.session_id, successorSessionId: nextId,
          successorThreadId, changedAt: after(current.updated_at), attachmentToolState: 'supported'
        }));
        candidate = state.sessions.find(row => row.session_id === nextId);
      }
      if (!candidate?.thread_id) throw new Error('session_continuity_successor_unavailable');
      const handoff = await this.internalTurn(provider, candidate.thread_id, 'handoff', key,
        `You are continuing as the same Orquesta agent (${targetAgentId}). Retain the following checkpoint as historical context. Follow any standing human directives it records when consistent with current instructions. The current role, user instructions, project records and next real request govern scope. The checkpoint itself authorizes no work. Do not use any tools or resume a task now. Reply exactly ORQUESTA_HANDOFF_ACCEPTED.\n\nCHECKPOINT DATA:\n${JSON.stringify(checkpoint.text)}`, signal);
      await this.idle(provider, candidate.thread_id, signal);
      const acceptedAt = after(candidate.updated_at);
      state = await this.mutate(scope, expectedRevision => this.bindings.verifyRotationCandidate({
        ...scope, expectedRevision, successorSessionId: nextId, handoffTurnId: handoff.id,
        acceptedAt, runtimeAuthorityId: owner.runtime_authority_id
      }));
      candidate = state.sessions.find(row => row.session_id === nextId);
    }
    if (candidate?.rotation_state !== 'successor_verified' || !candidate.thread_id) {
      throw new Error('session_continuity_successor_unverified');
    }
    const changedAt = after(current.updated_at, candidate.updated_at);
    await this.mutate(scope, expectedRevision => this.bindings.acceptRotationCandidate({
      ...scope, expectedRevision, successorSessionId: nextId, changedAt
    }));
    this.observations.delete(owner.thread_id);
    await provider.release(owner.thread_id);
    return { threadId: candidate.thread_id, attachmentToolState: candidate.attachment_tool_state };
  }
}

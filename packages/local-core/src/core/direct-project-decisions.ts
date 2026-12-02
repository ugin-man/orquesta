import { createHash } from 'node:crypto';
import path from 'node:path';
import { appendProjectActivity, readProjectActivities } from '@orquesta/project-structure/src/activity-ledger.js';
import type { ConversationRoleId } from '../contracts/p3-assistant';

type Source = { projectId: string; agentId: ConversationRoleId; messageId: string; threadId: string; turnId: string };
type Evidence = { label: string; url: string };
type HumanMessage = { messageId: string; text: string };

export class ActiveHumanMessages {
  private readonly messages = new Map<string, { current: HumanMessage }>();

  bind(threadId: string, turnId: string, initial: HumanMessage) {
    const key = `${threadId}:${turnId}`;
    const entry = { current: initial };
    this.messages.set(key, entry);
    return {
      current: () => entry.current,
      close: () => { if (this.messages.get(key) === entry) this.messages.delete(key); },
    };
  }

  steer(threadId: string, turnId: string, message: HumanMessage) {
    const key = `${threadId}:${turnId}`;
    const entry = this.messages.get(key);
    if (entry) entry.current = message;
  }
}

interface Decision {
  id: string;
  kind: 'decision' | 'trial';
  title: string;
  project_id: string;
  author: { agent_id: string };
  source: { speaker: 'human'; message_ref: string; conversation_ref: string; turn_ref: string };
  evidence_refs: string[];
  links: Array<{ label: string; href: string }>;
  causal_links?: Array<{ relationship: 'supersedes'; activity_id: string }>;
  created_at: string;
}

function evidenceLink(value: unknown): Evidence {
  const item = value as Partial<Evidence> | null;
  if (!item || typeof item.label !== 'string' || !item.label.trim() || typeof item.url !== 'string') {
    throw new Error('direct_decision_evidence_invalid');
  }
  const url = item.url.trim();
  if (/^https?:\/\//i.test(url)) {
    const link = new URL(url);
    if (link.username || link.password) throw new Error('direct_decision_evidence_invalid');
    return { label: item.label.trim(), url: link.href };
  }
  const ref = url.replace(/^\.\//, '');
  if (!ref || ref.includes('\\') || ref.includes('\0') || path.win32.parse(ref).root
    || /^[a-z][a-z\d+.-]*:/i.test(ref) || ref.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('direct_decision_evidence_invalid');
  }
  return { label: item.label.trim(), url: ref };
}

export const directDecisionRecordTool = {
  type: 'function', name: 'orquesta_direct_decision_record',
  description: 'Share an agreed direction or a trial with an observed outcome. Link an earlier decision or trial it replaces by its recorded ID. Use the language of the conversation.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['summary', 'evidence'],
    properties: {
      summary: { type: 'string', minLength: 1, maxLength: 1000 },
      kind: { type: 'string', enum: ['decision', 'trial'] },
      supersedes: { type: 'array', items: { type: 'string' } },
      evidence: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['label', 'url'], properties: { label: { type: 'string' }, url: { type: 'string' } } } },
    } },
};

export const directDecisionReadTool = {
  type: 'function', name: 'orquesta_project_decisions_read',
  description: 'Read decisions and observed trials from direct chats, newest first. Use offset for earlier records. Each result identifies its source message and any record it replaces.',
  inputSchema: { type: 'object', additionalProperties: false,
    properties: { agentId: { type: ['string', 'null'] }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 50 } } },
};

export function recordDirectProjectDecision(root: string, source: Source, args: unknown): Decision {
  const input = args as { summary?: unknown; evidence?: unknown; kind?: unknown; supersedes?: unknown } | null;
  if (!input || typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > 1000 || !Array.isArray(input.evidence)) {
    throw new Error('direct_decision_invalid');
  }
  const title = input.summary.trim();
  const kind = input.kind ?? 'decision';
  if (kind !== 'decision' && kind !== 'trial') throw new Error('direct_decision_kind_invalid');
  const identity = JSON.stringify([source.projectId, source.agentId, source.messageId, title]);
  const id = kind + ':' + createHash('sha256').update(identity).digest('hex');
  const supersedes = input.supersedes ?? [];
  if (!Array.isArray(supersedes) || supersedes.some(ref => typeof ref !== 'string' || ref === id)) {
    throw new Error('direct_decision_predecessor_invalid');
  }
  if (supersedes.length) {
    const known = new Set((readProjectActivities(root) as Decision[])
      .filter(record => record.project_id === source.projectId && (record.kind === 'decision' || record.kind === 'trial')).map(record => record.id));
    if (supersedes.some(ref => !known.has(ref))) throw new Error('direct_decision_predecessor_unknown');
  }
  const refs = input.evidence.map(evidenceLink);
  const entry = {
    id, kind, title,
    project_id: source.projectId, author: { agent_id: source.agentId },
    source: { speaker: 'human', message_ref: source.messageId, conversation_ref: source.threadId, turn_ref: source.turnId },
    evidence_refs: refs.filter(ref => !/^https?:\/\//i.test(ref.url)).map(ref => ref.url),
    links: refs.filter(ref => /^https?:\/\//i.test(ref.url)).map(ref => ({ label: ref.label, href: ref.url })),
    ...(supersedes.length ? { causal_links: [...new Set<string>(supersedes)].sort().map(activity_id => ({ relationship: 'supersedes', activity_id })) } : {}),
  };
  return appendProjectActivity(root, entry) as Decision;
}

export function readDirectProjectDecisions(root: string, projectId: string, args: unknown): Decision[] {
  const input = args as { agentId?: string | null; offset?: number; limit?: number } | null;
  if (!input || typeof input !== 'object') throw new Error('direct_decision_read_invalid');
  const { agentId, offset = 0, limit = 10 } = input;
  if ((agentId != null && typeof agentId !== 'string') || !Number.isSafeInteger(offset) || offset < 0
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('direct_decision_read_invalid');
  return (readProjectActivities(root) as Decision[]).filter(entry => (entry.kind === 'decision' || entry.kind === 'trial') && entry.project_id === projectId
    && entry.source?.speaker === 'human' && (!agentId || entry.author?.agent_id === agentId))
    .reverse().slice(offset, offset + limit);
}

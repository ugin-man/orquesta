import { createHash } from 'node:crypto';
import path from 'node:path';
import { appendProjectActivity, readProjectActivities } from '@orquesta/project-structure/src/activity-ledger.js';
import { isP3Specialist, type ConversationRoleId } from '../contracts/p3-assistant';

type Source = { projectId: string; agentId: ConversationRoleId; messageId: string; threadId: string; turnId: string; humanText?: string };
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

const planStatuses = ['idea', 'in_progress', 'partial', 'verified'] as const;
type PlanStatus = typeof planStatuses[number];
type ActivityKind = 'decision' | 'trial' | 'plan';
type Relationship = 'supersedes' | 'adopts' | 'related';

export interface ProjectMapRecord {
  id: string;
  kind: ActivityKind;
  details?: string;
  plan_status?: PlanStatus;
  title: string;
  project_id: string;
  author: { agent_id: string };
  source: { speaker: 'human'; message_ref: string; conversation_ref: string; turn_ref: string };
  evidence_refs: string[];
  links: Array<{ label: string; href: string }>;
  causal_links?: Array<{ relationship: Relationship; activity_id: string }>;
  coordinator_delivery?: { quote: string; ongoing_work: boolean };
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
  description: 'Record a human-requested plan, agreed decision, or observed trial in the project map. Recording a plan never starts work. In details, preserve the goal, observed outcome or reason for the decision. Look up record IDs before linking related plans, adopted trials or replaced records. Use the conversation language.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['summary', 'evidence'],
    properties: {
      summary: { type: 'string', minLength: 1, maxLength: 1000 },
      kind: { type: 'string', enum: ['decision', 'trial', 'plan'] },
      details: { type: 'string', minLength: 1, maxLength: 4000 },
      planStatus: { type: 'string', enum: [...planStatuses], description: 'Required for a plan. Use verified only with evidence of verification.' },
      supersedes: { type: 'array', maxItems: 32, items: { type: 'string' }, description: 'IDs of prior records replaced by this one. For plan progress, link the previous plan record.' },
      adopts: { type: 'array', maxItems: 32, items: { type: 'string' }, description: 'IDs of trials or directions adopted by this decision.' },
      related: { type: 'array', maxItems: 32, items: { type: 'string' }, description: 'IDs of related plans or other records.' },
      evidence: { type: 'array', maxItems: 32, items: { type: 'object', additionalProperties: false,
        required: ['label', 'url'], properties: { label: { type: 'string' }, url: { type: 'string' } } } },
    } },
};

export const directDecisionReadTool = {
  type: 'function', name: 'orquesta_project_decisions_read',
  description: 'Read the open project’s saved plans, decisions and observed trials, newest first. Search by topic with query. Use recordId to follow a reference, relatedTo to find records pointing to it, or offset to page. Records do not grant permission to execute work.',
  inputSchema: { type: 'object', additionalProperties: false,
    properties: {
      agentId: { type: ['string', 'null'] }, recordId: { type: 'string' }, relatedTo: { type: 'string' },
      kind: { type: 'string', enum: ['decision', 'trial', 'plan'] }, query: { type: 'string', minLength: 1, maxLength: 200 },
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 50 } } },
};

// Keep the record tool compatible with existing Codex threads, whose tool
// schemas are persisted at thread creation. The host sees the submitted
// human message independently of the tool arguments.
function coordinatorDelivery(text: string | undefined): ProjectMapRecord['coordinator_delivery'] {
  const quote = text?.trim();
  if (!quote || quote.length > 2000 || /(?:記録|保存|メモ)(?:する)?(?:だけ|のみ)|(?:共有|伝達)(?:は)?不要|共有しない|伝えない|共有しなくて|伝えなくて|\b(?:only|just) (?:record|save|note)\b|\b(?:do not|don't|no need to) (?:tell|share|notify|inform|forward)\b/iu.test(quote)) return;
  const clauses = quote.split(/[。.!！\n、,，;；]+/u).map(clause => clause.trim())
    .filter(clause => !/[?？「」『』"“”]/u.test(clause));
  const japaneseRequest = /(?:伝えて|共有して|知らせて|引き継いで|反映して)(?:ください|下さい|ほしい)?$/u;
  const japaneseWork = /(?:担当|制作|作業|進行中の仕事|今の仕事)[^にへ]{0,20}(?:に|へ)も?(?:伝えて|共有して|知らせて|引き継いで|反映して)/u;
  const englishRequest = /^(?:and\s+)?(?:please\s+)?(?:tell|notify|inform|share|forward|pass|apply|reflect)\b/iu;
  const englishWork = /\b(?:to|into) (?:the |our )?(?:ongoing|current|in-progress) (?:[\w-]+ ){0,4}(?:work|task|assignment)s?\b/iu;
  const ongoingWork = clauses.some(clause => (japaneseRequest.test(clause) && japaneseWork.test(clause))
    || (englishRequest.test(clause) && englishWork.test(clause)));
  const coordinator = clauses.some(clause => (japaneseRequest.test(clause) && /統括(?:者)?(?:に|へ)も?/u.test(clause))
    || (englishRequest.test(clause) && /\bcoordinator\b/iu.test(clause)));
  if (ongoingWork || coordinator) return { quote, ongoing_work: ongoingWork };
}

export function recordDirectProjectDecision(root: string, source: Source, args: unknown): ProjectMapRecord {
  const input = args as {
    summary?: unknown; evidence?: unknown; kind?: unknown; details?: unknown; planStatus?: unknown;
    supersedes?: unknown; adopts?: unknown; related?: unknown;
  } | null;
  if (!input || typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > 1000 || !Array.isArray(input.evidence) || input.evidence.length > 32) {
    throw new Error('direct_decision_invalid');
  }
  const title = input.summary.trim();
  const kind = input.kind ?? 'decision';
  if (kind !== 'decision' && kind !== 'trial' && kind !== 'plan') throw new Error('direct_decision_kind_invalid');
  const details = input.details;
  if (details !== undefined && (typeof details !== 'string' || !details.trim() || details.length > 4_000)) {
    throw new Error('direct_decision_details_invalid');
  }
  const status = input.planStatus as PlanStatus | undefined;
  if (kind === 'plan' ? !status || !planStatuses.includes(status) : status !== undefined) {
    throw new Error('direct_decision_plan_status_invalid');
  }
  if (status === 'verified' && input.evidence.length === 0) throw new Error('direct_decision_verification_evidence_required');
  const identity = JSON.stringify([source.projectId, source.agentId, source.messageId, title, ...(kind === 'plan' ? [status] : [])]);
  const id = kind + ':' + createHash('sha256').update(identity).digest('hex');
  const links: NonNullable<ProjectMapRecord['causal_links']> = [];
  for (const relationship of ['supersedes', 'adopts', 'related'] as const) {
    const references = input[relationship] ?? [];
    if (!Array.isArray(references) || references.length > 32 ||
      references.some(ref => typeof ref !== 'string' || ref === id) ||
      (relationship === 'adopts' && kind !== 'decision' && references.length > 0)) {
      throw new Error('direct_decision_relationship_invalid');
    }
    links.push(...[...new Set<string>(references)].sort().map(activity_id => ({ relationship, activity_id })));
  }
  if (links.length) {
    const known = new Map(projectRecords(root, source.projectId).map(record => [record.id, record.kind]));
    for (const link of links) {
      const target = known.get(link.activity_id);
      if (!target) throw new Error('direct_decision_predecessor_unknown');
      if ((link.relationship === 'adopts' && target === 'plan') ||
        (link.relationship === 'supersedes' && kind === 'plan' && target !== 'plan')) {
        throw new Error('direct_decision_relationship_invalid');
      }
    }
  }
  const refs = input.evidence.map(evidenceLink);
  const delivery = kind === 'decision' && isP3Specialist(source.agentId) ? coordinatorDelivery(source.humanText) : undefined;
  const entry = {
    id, kind, title,
    ...(delivery ? { coordinator_delivery: delivery } : {}),
    ...(typeof details === 'string' ? { details: details.trim() } : {}),
    ...(status ? { plan_status: status } : {}),
    project_id: source.projectId, author: { agent_id: source.agentId },
    source: { speaker: 'human', message_ref: source.messageId, conversation_ref: source.threadId, turn_ref: source.turnId },
    evidence_refs: refs.filter(ref => !/^https?:\/\//i.test(ref.url)).map(ref => ref.url),
    links: refs.filter(ref => /^https?:\/\//i.test(ref.url)).map(ref => ({ label: ref.label, href: ref.url })),
    ...(links.length ? { causal_links: links } : {}),
  };
  return appendProjectActivity(root, entry) as ProjectMapRecord;
}

export function projectRecords(root: string, projectId: string): ProjectMapRecord[] {
  return (readProjectActivities(root) as ProjectMapRecord[]).filter(entry =>
    (entry.kind === 'decision' || entry.kind === 'trial' || entry.kind === 'plan')
    && (entry.project_id === undefined || entry.project_id === projectId));
}

export function readDirectProjectDecisions(root: string, projectId: string, args: unknown): ProjectMapRecord[] {
  const input = args as { agentId?: string | null; recordId?: string; relatedTo?: string; kind?: ActivityKind; query?: string; offset?: number; limit?: number } | null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('direct_decision_read_invalid');
  const { agentId, recordId, relatedTo, kind, query, offset = 0, limit = 10 } = input;
  if ((agentId != null && typeof agentId !== 'string') ||
    (recordId !== undefined && typeof recordId !== 'string') ||
    (relatedTo !== undefined && typeof relatedTo !== 'string') ||
    (kind !== undefined && kind !== 'decision' && kind !== 'trial' && kind !== 'plan') ||
    (query !== undefined && (typeof query !== 'string' || !query.trim() || query.length > 200)) ||
    !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new Error('direct_decision_read_invalid');
  }
  const term = query?.trim().toLowerCase();
  return projectRecords(root, projectId).filter(entry =>
    (!agentId || entry.author?.agent_id === agentId) &&
    (recordId === undefined || entry.id === recordId) &&
    (relatedTo === undefined || entry.causal_links?.some(link => link.activity_id === relatedTo)) &&
    (kind === undefined || entry.kind === kind) &&
    (!term || [entry.title, entry.details, ...(entry.evidence_refs ?? [])].some(text => typeof text === 'string' && text.toLowerCase().includes(term)))
  ).reverse().slice(offset, offset + limit);
}

import { aggregateStepEvidence } from '../../../../packages/local-core/src/contracts/step-evidence';
import {
  P3_ASSISTANT_ID, P3_COORDINATOR_ID,
  type AgentSummary, type AssignmentArtifactRef, type AssignmentArtifactPreview, type AssistantRequestItem, type ConversationMessage,
  type DispatchSendResult, type ProjectActivityEntry, type WorkspaceSnapshot,
} from '../domain/models';
import type { SendMessageInput } from '../ports/desktop-client';

const implementationId = 'p3-specialist-000000000001-1';
const reviewId = 'p3-specialist-000000000002-1';
export const PREVIEW_WORK_START_MS = 3_000;
export const PREVIEW_DISCONNECT_MS = 8_000;
export const PREVIEW_RECONNECT_MS = 13_000;
export const PREVIEW_WORK_MS = 20_000;
export const PREVIEW_REVIEW_MS = 4_000;
const resultAfter = PREVIEW_WORK_MS + PREVIEW_REVIEW_MS;
const requestTitle = '顧客CSVの保存前チェック';
const scope = 'サンプルCSVで追加・更新・エラーの件数を確認し、重複メールはエラーとして表示する。';
const createdAt = '2026-08-10T08:42:00.000Z';
const executionId = 'preview-csv-execution';
const sampleReport = `顧客CSVの保存前チェック
追加2件、更新1件、エラー1件。
重複メールの1行はエラー。顧客データへの保存は未実施。
`;
const sampleArtifact = {
  path: 'reports/customer-import-preview.md',
  // Digest and length of the example report, not a live filesystem observation.
  sha256: 'cf5506cd93f5c2bd7536db0455a55e0927a96b8403eafb65f6e2617d0986bdaf',
  bytes: 157,
};
const checks = ['サンプル4行を確認：追加2件、更新1件、エラー1件。', '重複メールの行はエラーとして表示。顧客データへの保存は未実施。'];
const reviewedSummary = '保存前に4行の内訳を確認できました。重複メールの1行はエラーです。';
const previewMarker = 'BROWSER PREVIEW';
const seedMessageId = 'preview-csv-scope';
const earlierDecisionId = 'preview-csv-earlier-decision';
const trialId = 'preview-csv-validation-trial';
const decisionId = 'preview-csv-adopted-decision';
const earlierMessageId = 'preview-csv-earlier-policy';
const earlierDate = '2026-07-07T09:30:00.000Z';
const earlierPolicy = '重複メールは警告にし、取り込みを続ける方針にしました。';
const earlierDecision: ProjectActivityEntry = {
  id: earlierDecisionId, kind: 'decision', title: '重複メールを警告にする方針', createdAt: earlierDate,
  details: earlierPolicy, actor: P3_ASSISTANT_ID, source: earlierMessageId, evidenceRefs: [], links: [], planStatus: null, supersedes: [],
};

function message(id: string, targetAgentId: string, role: 'user' | 'agent', text: string, at = createdAt): ConversationMessage {
  return { id, targetAgentId, role, text, createdAt: at, authorLabel: role === 'user' ? 'You' : 'Preview', evidenceLabel: previewMarker };
}

function agent(id: string, displayName: string, role: string, roleSummary: string): AgentSummary {
  return {
    id, displayName, role, roleSummary, status: 'standby',
    currentTaskId: null, currentTaskTitle: null, parentAgentId: id.startsWith('p3-specialist-') ? P3_COORDINATOR_ID : null,
    lineId: null, teamId: null, progressPercent: null, lastEvidenceAt: null, recentEvidence: [], history: [],
  };
}

export class P3Journey {
  #startedAt: number | null = null;
  #sourceMessageId: string | null = null;
  #authorizationQuote: string | null = null;
  #sendCount = 0;

  constructor(private readonly simulateDisconnect = false) {}

  get disconnected() {
    return this.simulateDisconnect && this.#elapsed >= PREVIEW_DISCONNECT_MS && this.#elapsed < PREVIEW_RECONNECT_MS;
  }
  readonly messages = new Map<string, ConversationMessage[]>([
    [P3_ASSISTANT_ID, [
      message(earlierMessageId, P3_ASSISTANT_ID, 'agent', earlierPolicy, earlierDate),
      message(seedMessageId, P3_ASSISTANT_ID, 'user', '顧客CSVを保存する前に、重複メールの扱いを確認したい。'),
      message('preview-csv-reply', P3_ASSISTANT_ID, 'agent',
        '重複メールをエラーの内訳に出しましょう。このブラウザプレビューでは、相談・委任・結果をサンプルで試せます。「この内容で依頼します」と送ると、保存前チェックのサンプルが始まります。', '2026-08-10T08:42:01.000Z'),
    ]],
    [P3_COORDINATOR_ID, [message('preview-coordinator', P3_COORDINATOR_ID, 'agent', '依頼が確定したら、CSV担当にサンプルの確認を渡します。')]],
    [reviewId, [message('preview-reviewer', reviewId, 'agent', '取り込み画面の案内や、エラー表示について直接相談できます。')]],
  ]);

  get #elapsed() { return this.#startedAt === null ? -1 : Date.now() - this.#startedAt; }

  snapshot(base: WorkspaceSnapshot): WorkspaceSnapshot {
    const working = this.#elapsed >= PREVIEW_WORK_START_MS && this.#elapsed < PREVIEW_WORK_MS;
    const reviewing = this.#elapsed >= PREVIEW_WORK_MS && this.#elapsed < resultAfter;
    const agents = [
      agent(P3_ASSISTANT_ID, 'アシスタント', 'assistant', '相談と依頼の整理'),
      agent(P3_COORDINATOR_ID, '統括者', 'coordinator', '担当の調整と結果確認'),
      agent(implementationId, 'CSV担当', 'specialist', '顧客CSVの取り込みと重複検査'),
      agent(reviewId, '画面レビュー担当', 'specialist', '取り込み画面の案内とエラー表示'),
      agent('p3-specialist-000000000003-1', 'データ仕様担当', 'specialist', '取り込み形式の仕様'),
      ...base.agents.filter(item => ['orquesta-admin', 'user-support'].includes(item.id)),
    ];
    const completed = this.#elapsed >= resultAfter;
    const activities: ProjectActivityEntry[] = [earlierDecision];
    if (completed) activities.push(
      { id: trialId, kind: 'trial', title: 'サンプル4行で重複エラーを試す',
        details: reviewedSummary, actor: implementationId, source: null,
        evidenceRefs: [sampleArtifact.path], links: [], planStatus: 'verified', supersedes: [], related: [earlierDecisionId] },
      { id: decisionId, kind: 'decision', title: '重複メールを保存前エラーにする方針',
        details: 'サンプルで重複行を特定できたため、エラー表示を採用する。', actor: P3_ASSISTANT_ID,
        source: this.#sourceMessageId, evidenceRefs: [sampleArtifact.path], links: [],
        planStatus: null, supersedes: [earlierDecisionId], adopts: [trialId] },
    );
    const active = this.disconnected ? [] : working ? [agents[2], agents[3]] : reviewing ? [agents[1]] : [];
    for (const worker of active) Object.assign(worker, { status: 'working', currentTaskTitle: requestTitle });
    return {
      ...base,
      project: { ...base.project, agentCount: agents.length, provenWorkingAgentCount: active.length },
      participants: base.participants.map(item => ({ ...item, orchestratorAgentId: P3_COORDINATOR_ID })),
      agents,
      tasks: [], attention: [], phases: [], recentEvents: [], inspectionRuns: [],
      projectMap: {
        files: completed ? [{ path: sampleArtifact.path, kind: 'file' }] : [],
        activities,
      },
      ...(completed ? { projectInsight: {
        id: 'd'.repeat(64),
        ja: {
          title: '重複メールの旧方針と今回の試行を確認',
          whyNow: '以前は警告として扱う方針でした。今回のサンプルでは保存前のエラーで重複行が見つかりました。',
          question: '旧方針と試行結果を踏まえて、他の取り込み経路も同じ判定にそろえますか？',
        },
        en: {
          title: 'Review the earlier duplicate-email policy',
          whyNow: 'The older policy used a warning. The new sample found the duplicate before saving by treating it as an error.',
          question: 'Should other import paths apply the same validation?',
        },
        evidence: [{ kind: 'record', recordId: earlierDecisionId }, { kind: 'record', recordId: trialId }],
      } } : {}),
    };
  }

  send(input: SendMessageInput): { result: DispatchSendResult; started: boolean } {
    const { text, targetAgentId } = input;
    const dispatchId = `preview-send-${++this.#sendCount}`;
    const threadId = `preview-thread-${targetAgentId}`;
    const turnId = `preview-turn-${this.#sendCount}`;
    const at = Date.now();
    const submit = targetAgentId === P3_ASSISTANT_ID && /^この内容で依頼します[。！!]?$/u.test(text.trim());
    const starts = submit && this.#startedAt === null;
    if (starts) {
      this.#startedAt = at;
      this.#sourceMessageId = dispatchId;
      this.#authorizationQuote = text;
    }
    const reply = targetAgentId === P3_ASSISTANT_ID
      ? starts ? '保存前チェックをCSV担当に任せました。このまま相談を続けられます。'
        : submit ? 'この依頼はすでに受付済みです。'
        : '保存前には追加・更新・エラーの件数を表示し、重複メールの行をエラーとして示す例を確認できます。'
      : targetAgentId === reviewId ? '画面ではエラー件数の隣から行番号と理由を確認できると、保存前に修正しやすくなります。'
        : 'CSVの内容を確認するサンプルです。重複メールはエラーとして扱います。';
    const messages = this.messages.get(targetAgentId) ?? [];
    this.messages.set(targetAgentId, [...messages,
      { ...message(dispatchId, targetAgentId, 'user', text, new Date(at).toISOString()), threadId, turnId },
      { ...message(`${dispatchId}-reply`, targetAgentId, 'agent', reply, new Date(at + 1).toISOString()), threadId, turnId },
    ]);
    return { result: { receipt: { dispatchId, threadId, turnId }, dispatchRecovery: null }, started: starts };
  }

  readArtifact(artifact: AssignmentArtifactRef): AssignmentArtifactPreview {
    if (this.#elapsed < resultAfter || artifact.executionId !== executionId
        || artifact.attempt !== 0 || artifact.path !== sampleArtifact.path) {
      throw new Error('The sample artifact is unavailable.');
    }
    return { path: artifact.path, text: sampleReport };
  }

  requests(): AssistantRequestItem[] {
    if (this.#startedAt === null || this.#sourceMessageId === null) return [];
    const elapsed = this.#elapsed;
    const state = elapsed < PREVIEW_WORK_START_MS ? 'preparing' : elapsed < PREVIEW_WORK_MS ? 'working' : elapsed < resultAfter ? 'reviewing' : 'completed';
    const activity = state === 'preparing' ? 'queued' : this.disconnected ? 'unconfirmed' : 'running';
    const activityOwner = state === 'reviewing' ? 'coordinator' : 'specialist';
    const reviewTitle = '重複エラーの案内を確認';
    const start = new Date(this.#startedAt).toISOString();
    const end = new Date(this.#startedAt + resultAfter).toISOString();
    const execution: NonNullable<AssistantRequestItem['execution']> = {
      id: executionId, state,
      stepProgress: aggregateStepEvidence([{
        stepId: 'csv-check', specialistId: 'csv', specialistLabel: 'CSV担当', taskTitle: requestTitle,
        agentId: implementationId, taskId: 'preview-csv', status: state, activity, activityOwner,
        ...(state === 'completed' ? {
          result: reviewedSummary,
          evidence: { artifacts: [sampleArtifact], checks },
        } : {}),
      }, {
        stepId: 'csv-guidance', specialistId: 'review', specialistLabel: '画面レビュー担当', taskTitle: reviewTitle,
        agentId: reviewId, taskId: 'preview-guidance', status: state, activity, activityOwner,
      }]),
    };
    return [{
      id: 'preview-csv-request', revision: 1, status: 'confirmed', title: requestTitle, scope,
      decisions: '重複メールはエラー。サンプルの読み取りのみ。', openQuestions: '', targetFlow: '顧客データ',
      sourceMessageId: this.#sourceMessageId, authorizationQuote: this.#authorizationQuote, updatedAt: start,
      executionMode: 'execute', executionState: elapsed < PREVIEW_WORK_START_MS ? 'not_dispatched' : state,
      execution: elapsed < PREVIEW_WORK_START_MS ? null : execution,
      planning: {
        intentId: 'preview-csv-plan', requestRevision: 1, state: 'ready', coordinatorAgentId: P3_COORDINATOR_ID,
        threadId: null, turnId: null, error: null,
        proposal: {
          summary: scope, acceptanceCriteria: checks, openQuestions: [],
          specialists: [{ id: 'csv', title: 'CSV担当', specialty: 'CSV validation', existingAgentId: implementationId,
            model: null, effort: null, contextRefs: [], requiredSkills: [], requiredTools: [] },
          { id: 'review', title: '画面レビュー担当', specialty: 'Error guidance', existingAgentId: reviewId,
            model: null, effort: null, contextRefs: [], requiredSkills: [], requiredTools: [] }],
          steps: [{ id: 'csv-check', title: requestTitle, description: scope, specialistId: 'csv', dependsOn: [] },
          { id: 'csv-guidance', title: reviewTitle, description: '重複時の案内を確認する。', specialistId: 'review', dependsOn: [] }],
        },
      },
      conversation: [
        { id: 'preview-csv-intake', kind: 'handoff', createdAt: start, title: requestTitle, text: scope, threadId: null, turnId: null,
          targetAgentId: P3_COORDINATOR_ID, senderAgentId: P3_ASSISTANT_ID, senderLabel: 'Assistant' },
        ...(elapsed < PREVIEW_WORK_START_MS ? [] : [{ id: 'preview-csv-handoff', kind: 'handoff' as const, createdAt: start, title: requestTitle, text: scope, threadId: null, turnId: null,
          targetAgentId: implementationId, senderAgentId: P3_COORDINATOR_ID, senderLabel: 'Coordinator' },
        { id: 'preview-guidance-handoff', kind: 'handoff' as const, createdAt: start, title: reviewTitle, text: '重複時の案内を確認する。', threadId: null, turnId: null,
          targetAgentId: reviewId, senderAgentId: P3_COORDINATOR_ID, senderLabel: 'Coordinator' }]),
        ...(state === 'completed' ? [{
          id: 'preview-csv-result', kind: 'result' as const, createdAt: end, title: requestTitle, text: reviewedSummary,
          threadId: null, turnId: null, targetAgentId: P3_ASSISTANT_ID, senderAgentId: P3_COORDINATOR_ID, senderLabel: 'Coordinator',
          work: execution, requestRevision: 1,
          outputs: [{
            executionId, attempt: 0, title: requestTitle, agentId: implementationId, agentLabel: 'CSV担当',
            accepted: true, artifacts: [sampleArtifact], checks,
          }],
        }] : []),
      ],
    }];
  }
}

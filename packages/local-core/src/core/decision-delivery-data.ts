import { createHash } from 'node:crypto';
import { appendProjectActivity, readProjectActivities } from '@orquesta/project-structure/src/activity-ledger.js';
import { P3_COORDINATOR_ID } from '../contracts/p3-assistant';
import type { ProjectMapRecord } from './direct-project-decisions';

export const DECISION_RECEIPT_KIND = 'specialist_decision_delivery';

export type WorkAdjustment = { executionId: string; instructions: string };
export type DecisionDeliveryReceipt = {
  decision_id: string;
  project_id: string;
  created_at: string;
  status: 'received' | 'failed';
  summary: string;
  adjustments: WorkAdjustment[];
  source: { message_ref: string; conversation_ref?: string; turn_ref?: string };
};

export function decisionDeliveryId(decisionId: string) {
  return `decision-delivery-${createHash('sha256').update(decisionId).digest('hex')}`;
}

export function recordDecisionDelivery(
  root: string, decision: ProjectMapRecord,
  result: Pick<DecisionDeliveryReceipt, 'status' | 'summary' | 'adjustments'>,
  turn?: { threadId: string; turnId: string }
) {
  appendProjectActivity(root, {
    id: decisionDeliveryId(decision.id), kind: DECISION_RECEIPT_KIND, title: decision.title,
    project_id: decision.project_id, decision_id: decision.id, author: { agent_id: P3_COORDINATOR_ID },
    source: { message_ref: decision.id, ...(turn ? { conversation_ref: turn.threadId, turn_ref: turn.turnId } : {}) },
    ...result
  });
}

export function decisionDeliveryReceipts(root: string, projectId: string): DecisionDeliveryReceipt[] {
  return (readProjectActivities(root) as Array<DecisionDeliveryReceipt & { kind: string }>).filter(entry =>
    entry.kind === DECISION_RECEIPT_KIND && entry.project_id === projectId
      && typeof entry.decision_id === 'string' && Array.isArray(entry.adjustments));
}

export function adjustmentsForExecution(receipts: DecisionDeliveryReceipt[], executionId: string, through?: string) {
  return receipts.flatMap(receipt => receipt.status === 'received' && (!through || receipt.created_at <= through)
    ? receipt.adjustments.filter(adjustment => adjustment.executionId === executionId)
      .map(({ instructions }) => ({ decisionId: receipt.decision_id, instructions }))
    : []);
}

export function decisionReviewId(workId: string, adjustments: ReturnType<typeof adjustmentsForExecution>) {
  if (!adjustments.length) return `${workId}-review`;
  return `${workId}-review-${createHash('sha256').update(JSON.stringify(adjustments)).digest('hex').slice(0, 24)}`;
}

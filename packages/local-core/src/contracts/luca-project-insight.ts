export type LucaInsightEvidence =
  | { kind: 'record'; recordId: string }
  | { kind: 'file'; path: string; change: 'added' | 'removed' };

export interface LucaInsightCopy {
  title: string;
  whyNow: string;
  question: string;
}

export interface LucaProjectInsight {
  id: string;
  ja: LucaInsightCopy;
  en: LucaInsightCopy;
  evidence: LucaInsightEvidence[];
}

function boundedText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && Boolean(value.trim());
}

export function parseLucaInsightCopy(value: unknown): LucaInsightCopy | null {
  if (!value || typeof value !== 'object') return null;
  const { title, whyNow, question } = value as Partial<LucaInsightCopy>;
  return boundedText(title, 140) && boundedText(whyNow, 400) && boundedText(question, 300)
    ? { title: title.trim(), whyNow: whyNow.trim(), question: question.trim() } : null;
}

export function isLucaInsightPath(value: unknown): value is string {
  return boundedText(value, 512) && !/[\\:\x00-\x1f]/u.test(value)
    && value.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

export function parseLucaProjectInsight(value: unknown): LucaProjectInsight | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const input = value as Partial<LucaProjectInsight>;
  if (typeof input.id !== 'string' || !/^[a-f0-9]{64}$/u.test(input.id)) return undefined;
  const ja = parseLucaInsightCopy(input.ja);
  const en = parseLucaInsightCopy(input.en);
  if (!ja || !en || !Array.isArray(input.evidence) || input.evidence.length < 1 || input.evidence.length > 4) return undefined;
  const evidence: LucaInsightEvidence[] = [];
  for (const ref of input.evidence) {
    if (ref?.kind === 'record' && boundedText(ref.recordId, 256)) {
      evidence.push({ kind: 'record', recordId: ref.recordId });
    } else if (ref?.kind === 'file' && isLucaInsightPath(ref.path) && (ref.change === 'added' || ref.change === 'removed')) {
      evidence.push({ kind: 'file', path: ref.path, change: ref.change });
    } else {
      return undefined;
    }
  }
  return { id: input.id, ja, en, evidence };
}

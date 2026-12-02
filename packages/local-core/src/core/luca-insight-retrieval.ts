import type { ProjectActivityUi } from '../contracts/orquesta-ui';

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
const commonWords = new Set('the and are was were with from this that for into use will can should our their about の する こと ため ある いる ない'.split(' '));

function terms(text: string): Set<string> {
  const words = new Set<string>();
  for (const part of wordSegmenter.segment(text.normalize('NFKC').toLowerCase())) {
    if (part.isWordLike && part.segment.length > 1 && !commonWords.has(part.segment)) words.add(part.segment);
  }
  return words;
}

function references(record: ProjectActivityUi): string[] {
  return [...record.supersedes, ...(record.adopts ?? []), ...(record.related ?? [])];
}

export function retiredProjectRecords(records: readonly ProjectActivityUi[]): Set<string> {
  const retired = new Set<string>();
  for (const record of records) {
    // A trial can challenge a decision. A recorded decision can settle it.
    if (record.kind !== 'decision' && record.planStatus !== 'verified') continue;
    for (const id of record.supersedes) retired.add(id);
    for (const id of record.adopts ?? []) retired.add(id);
  }
  return retired;
}

/** Match the changed material against the local ledger. Only the selected excerpts go to Luca. */
export function retrieveProjectRecords<T extends ProjectActivityUi>(
  records: readonly T[], changed: readonly T[], paths: readonly string[], limit: number,
): T[] {
  const queries = new Set(changed.flatMap(record => [...terms(`${record.title} ${record.details ?? ''}`)]));
  for (const path of paths) {
    for (const term of terms(path)) queries.add(term);
  }
  const changedIds = new Set(changed.map(record => record.id));
  const linkedIds = new Set(changed.flatMap(references));
  const frequencies = new Map<string, number>();
  const candidates = records.flatMap((record, index) => {
    if (changedIds.has(record.id)) return [];
    const search = [record.title, record.details, ...record.evidenceRefs.slice(0, 4)].filter(Boolean).join(' ');
    const matches = [...terms(search)].filter(term => queries.has(term));
    for (const term of matches) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    const linked = linkedIds.has(record.id) || references(record).some(id => changedIds.has(id));
    return linked || matches.length ? [{ record, matches, linked, index }] : [];
  });
  return candidates.map(candidate => ({
    ...candidate,
    score: candidate.matches.reduce((score, term) => score + Math.log(1 + records.length / frequencies.get(term)!), 0),
  })).sort((left, right) => Number(right.linked) - Number(left.linked) || right.score - left.score || right.index - left.index)
    .slice(0, limit).map(candidate => candidate.record);
}

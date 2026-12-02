export interface SearchableSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly cues?: readonly string[];
}

interface SkillSearchIndex<T> {
  find(query: string): T | null;
}

interface Posting<T> {
  skill: T;
  evidence: number;
}

interface Score {
  value: number;
  matches: number;
  hasFullWord: boolean;
}

const words = new Intl.Segmenter('ja', { granularity: 'word' });
const functionWords = new Set([
  'about', 'after', 'and', 'are', 'before', 'but', 'can', 'could', 'for', 'from',
  'have', 'how', 'into', 'its', 'just', 'like', 'may', 'might', 'need', 'our',
  'please', 'some', 'than', 'that', 'the', 'their', 'them', 'then', 'these',
  'this', 'those', 'use', 'want', 'was', 'were', 'what', 'when', 'where',
  'which', 'while', 'who', 'will', 'with', 'would', 'you', 'your',
  'ある', 'いる', 'した', 'する', 'たい', 'でき', 'ない', 'なる',
]);

function foldPlural(token: string): string {
  if (!/^[a-z]{4,}s$/u.test(token)) return token;
  if (token.endsWith('ies')) return token.slice(0, -3) + 'y';
  if (/(?:ches|shes|xes|sses|zzes)$/u.test(token)) return token.slice(0, -2);
  return /(?:ss|us|is|as)$/u.test(token) ? token : token.slice(0, -1);
}

function normalize(text: string): string {
  return text.normalize('NFKC').trim().toLowerCase();
}

function tokens(text: string): Set<string> {
  const result = new Set<string>();
  for (const { segment, isWordLike } of words.segment(normalize(text))) {
    if (!isWordLike || functionWords.has(segment)) continue;
    if (/^[a-z]+$/u.test(segment) && segment.length < 3) continue;
    if (segment.length < 2 && !/^\p{Script=Han}$/u.test(segment)) continue;
    if (/^\p{Number}+$/u.test(segment)) continue;
    result.add(foldPlural(segment));
  }
  return result;
}

/** Index distinct words once. Common words carry less evidence, and close matches stay silent. */
export function createSkillSearchIndex<T extends SearchableSkill>(catalog: readonly T[]): SkillSearchIndex<T> {
  const postings = new Map<string, Posting<T>[]>();
  let enabledCount = 0;

  for (const skill of catalog) {
    if (!skill.enabled) continue;
    enabledCount += 1;

    const evidence = new Map<string, number>();
    const add = (text: string, weight: number) => {
      for (const token of tokens(text)) {
        evidence.set(token, Math.max(weight, evidence.get(token) ?? 0));
      }
    };
    add(skill.name, 1.2);
    add(skill.description, 0.8);
    for (const cue of skill.cues ?? []) add(cue, 1);

    for (const [token, weight] of evidence) {
      const existing = postings.get(token);
      const posting = { skill, evidence: weight };
      if (existing) existing.push(posting);
      else postings.set(token, [posting]);
    }
  }

  return {
    find(query) {
      const queryTerms = tokens(query);
      if (queryTerms.size < 2) {
        const term = queryTerms.values().next().value;
        if (!term || Array.from(term).length < 2) return null;
        const matches = postings.get(term);
        const match = matches?.length === 1 ? matches[0] : undefined;
        if (match && normalize(match.skill.name) === normalize(query)) {
          return match.skill;
        }
        return null;
      }
      const scores = new Map<T, Score>();
      for (const term of queryTerms) {
        const matches = postings.get(term);
        if (!matches) continue;
        const rarity = Math.min(2.4, 1 + 0.65 * Math.log2((enabledCount + 1) / (matches.length + 1)));
        const weight = term.length === 1 ? 0.65 * rarity : rarity;
        for (const { skill, evidence } of matches) {
          const score = scores.get(skill) ?? { value: 0, matches: 0, hasFullWord: false };
          score.value += weight * evidence;
          score.matches += 1;
          score.hasFullWord ||= term.length > 1;
          scores.set(skill, score);
        }
      }

      let best: { skill: T; score: Score } | undefined;
      let runnerUp = 0;
      for (const [skill, score] of scores) {
        if (score.matches < 2 || !score.hasFullWord) continue;
        if (!best || score.value > best.score.value) {
          runnerUp = best?.score.value ?? 0;
          best = { skill, score };
        } else {
          runnerUp = Math.max(runnerUp, score.value);
        }
      }
      if (!best || best.score.matches / queryTerms.size < 0.4 || best.score.value < 1.55) return null;
      if (best.score.value - runnerUp < Math.max(0.45, best.score.value * 0.16)) return null;
      return best.skill;
    },
  };
}

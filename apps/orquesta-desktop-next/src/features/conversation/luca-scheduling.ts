import type { ComposerCapability } from '../../../../../packages/local-core/src/shared/composer-capability';
import { createSkillSearchIndex } from './skill-search';

const ENGLISH_INTENT = /\b(?:schedule|remind me|run|send|post|check)\b[\s\S]{0,80}\b(?:at\s+\d{1,2}(?::\d{2})?(?:\s*[ap]m)?|every\s+(?:day|week|month|morning|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|tomorrow\s+at|daily\s+at|weekly\s+on)\b/iu;
const JAPANESE_INTENT = /(?:毎日|毎週|毎月|明日|\d{1,2}(?:時|:\d{2}))[\s\S]{0,60}(?:実行|送信|投稿|確認|知らせ|リマインド|予約|スケジュール)(?:して|する|を)?/u;
const skillInvocation = /(?:^|[^\p{L}\p{N}\p{M}_$])\$[\p{L}_][\p{L}\p{N}\p{M}_.:-]*/u;
const schedulingIdentity = /(?:^|[^\p{L}\p{N}\p{M}])(?:calendars?|schedules?|schedulers?|scheduling)(?![\p{L}\p{N}\p{M}])|カレンダー|スケジュール|予定|日程|リマインド|予約|(?:^|\W)(?:cron|reminder)(?:$|\W)/u;
const schedulingCue = /(?:^|[^\p{L}\p{N}\p{M}])(?:calendars?|sched(?:ule[ds]?|uling|ulers?)?)(?![\p{L}\p{N}\p{M}])|毎朝|カレンダー|スケジュール|(?:予定|日程)(?:を|の)?(?:確認|調整|照会|追加)|(?:^|[^\p{L}\p{N}\p{M}])スケ(?:ジ(?:ュ(?:ー)?)?)?(?=$|[\s、。！？])/u;

function normalize(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
}

function namePattern(value: string): RegExp | null {
  const name = normalize(value);
  if ([...name].length < 2 || !/\p{L}/u.test(name)) return null;
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundary = '[^\\p{L}\\p{N}\\p{M}_-]';
  return new RegExp(`(?:^|${boundary})${escapedName}(?=$|${boundary})`, 'u');
}

/**
 * Whole names and IDs take precedence. Hyphenated and underscored IDs also
 * have a space-separated alias. Descriptions are not treated as alias lists.
 */
export function createLucaCapabilityMatcher(skills: readonly ComposerCapability[]) {
  const available = skills.filter((skill) => skill.enabled);
  const names = available.map(skill => {
    const aliases = [...new Set([skill.name, skill.name.replace(/[-_]+/gu, ' ')].map(normalize))];
    return { skill, aliases, patterns: aliases.map(namePattern).filter((p): p is RegExp => p !== null) };
  });
  const index = createSkillSearchIndex(available);
  const scheduler = available.find(skill => schedulingIdentity.test(normalize(skill.name)))
    ?? available.find(skill => schedulingIdentity.test(normalize(skill.description))) ?? null;
  return (draft: string): ComposerCapability | null => {
    if (!available.length || !draft.trim() || skillInvocation.test(draft)) return null;
    const query = normalize(draft);
    const explicit = names.filter(entry => entry.patterns.some(pattern => pattern.test(query)));
    if (explicit.length) return explicit.length === 1 ? explicit[0].skill : index.find(query);
    if (/^(?:[a-z]{3,}|[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]{2,})$/u.test(query)) {
      const prefixes = names.filter(entry => entry.aliases.some(alias => alias.startsWith(query)));
      if (prefixes.length === 1) return prefixes[0].skill;
    }
    if (scheduler && (schedulingCue.test(query) || ENGLISH_INTENT.test(query) || JAPANESE_INTENT.test(query))) return scheduler;
    return index.find(query);
  };
}

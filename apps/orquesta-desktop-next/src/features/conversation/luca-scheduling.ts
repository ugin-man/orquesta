import type { EnabledSkillCapability } from '../../domain/models';
import { createSkillSearchIndex } from './skill-search';

const ENGLISH_INTENT = /\b(?:schedule|remind me|run|send|post|check)\b[\s\S]{0,80}\b(?:at\s+\d{1,2}(?::\d{2})?(?:\s*[ap]m)?|every\s+(?:day|week|month|morning|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|tomorrow\s+at|daily\s+at|weekly\s+on)\b/iu;
const JAPANESE_INTENT = /(?:毎日|毎週|毎月|明日|\d{1,2}(?:時|:\d{2}))[\s\S]{0,60}(?:実行|送信|投稿|確認|知らせ|リマインド|予約|スケジュール)(?:して|する|を)?/u;
const skillId = /^[\p{L}_][\p{L}\p{N}\p{M}_.:-]*$/u;
const skillInvocation = /(?:^|[^\p{L}\p{N}\p{M}_$])\$[\p{L}_][\p{L}\p{N}\p{M}_.:-]*/u;
const schedulingIdentity = /(?:^|[^\p{L}\p{N}\p{M}])(?:calendar|schedule|scheduler|scheduling)(?![\p{L}\p{N}\p{M}])|カレンダー|スケジュール|予定|日程|リマインド|予約|(?:^|\W)(?:cron|reminder)(?:$|\W)/u;
const schedulingCue = /(?:^|[^\p{L}\p{N}\p{M}])(?:calendars?|sched(?:ule[ds]?|uling|ulers?)?)(?![\p{L}\p{N}\p{M}])|毎朝|カレンダー|スケジュール|(?:^|[^\p{L}\p{N}\p{M}])スケ(?:ジ(?:ュ(?:ー)?)?)?(?=$|[\s、。！？])/u;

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
export function createLucaSkillMatcher(skills: readonly EnabledSkillCapability[]) {
  const available = skills.filter((skill) => skill.enabled && skillId.test(skill.id));
  const names = available.map(skill => ({
    skill,
    patterns: [...new Set([skill.name, skill.id, skill.id.replace(/[-_]+/gu, ' ')].map(normalize))]
      .map(namePattern).filter((p): p is RegExp => p !== null),
  }));
  const index = createSkillSearchIndex(available);
  const scheduler = available.find(skill => schedulingIdentity.test(normalize(`${skill.id} ${skill.name}`)))
    ?? available.find(skill => schedulingIdentity.test(normalize(skill.description))) ?? null;
  return (draft: string): EnabledSkillCapability | null => {
    if (!available.length || !draft.trim() || skillInvocation.test(draft)) return null;
    const query = normalize(draft);
    const explicit = names.find(entry => entry.patterns.some(pattern => pattern.test(query)));
    if (explicit) return explicit.skill;
    if (scheduler && (schedulingCue.test(query) || ENGLISH_INTENT.test(query) || JAPANESE_INTENT.test(query))) return scheduler;
    return index.find(query);
  };
}

/** Prefix the selected Codex skill invocation while preserving the draft verbatim. */
export function attachSkillToDraft(draft: string, skill: EnabledSkillCapability): string {
  if (!skill.enabled || !skillId.test(skill.id) || skillInvocation.test(draft)) return draft;

  const separator = draft && !/^\s/u.test(draft) ? ' ' : '';
  return `$${skill.id}${separator}${draft}`;
}

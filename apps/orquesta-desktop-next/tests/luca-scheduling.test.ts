import { describe, expect, test } from 'vitest';
import { attachSkillToDraft, createLucaSkillMatcher } from '../src/features/conversation/luca-scheduling';
import type { EnabledSkillCapability } from '../src/domain/models';

const schedulingSuggestion = (draft: string, skills: EnabledSkillCapability[]) => createLucaSkillMatcher(skills)(draft);

const scheduler = { id: 'schedule', name: 'Schedule', description: 'Schedule recurring tasks', enabled: true as const };

describe('Luca scheduling suggestion', () => {
  test('recognizes explicit English and Japanese timing intent', () => {
    expect(schedulingSuggestion('Run the report every day at 9', [scheduler])).toEqual(scheduler);
    expect(schedulingSuggestion('毎日9時にレポートを送信して', [scheduler])).toEqual(scheduler);
    expect(schedulingSuggestion('スケ', [scheduler])).toBe(scheduler);
    expect(schedulingSuggestion('sched', [scheduler])).toBe(scheduler);
    expect(schedulingSuggestion('スケッチを描いて', [scheduler])).toBeNull();
    const art = { ...scheduler, id: 'design:asset-review', name: 'Asset review' };
    expect(schedulingSuggestion('Asset review please', [scheduler, art])).toBe(art);
    expect(attachSkillToDraft('Asset review please', art)).toBe('$design:asset-review Asset review please');
  });

  test('fails closed without strong intent or a runtime-enabled scheduling skill', () => {
    expect(schedulingSuggestion('Maybe deal with this later', [scheduler])).toBeNull();
    expect(schedulingSuggestion('Run the report every day at 9', [])).toBeNull();
  });

  test('adds an explicit skill invocation without replacing the draft', () => {
    expect(attachSkillToDraft('Run the report every day at 9', scheduler))
      .toBe('$schedule Run the report every day at 9');
    expect(schedulingSuggestion('$schedule Run the report every day at 9', [scheduler])).toBeNull();
  });

  test('matches an ordinary request to a registered capability and leaves ambiguous drafts alone', () => {
    const cutout = { id: 'media:cutout', name: 'Cutout', description: 'Remove a photo background',
      enabled: true as const, cues: ['画像の背景を消す', '写真から背景を取り除く'] };
    const duplicates = { id: 'data:dedupe', name: 'Dedupe', description: 'Identify duplicate table rows',
      enabled: true as const, cues: ['表の重複を探す', '重複行を見つける'] };
    const match = createLucaSkillMatcher([scheduler, cutout, duplicates]);
    expect(match('画像の背景を消したい')).toBe(cutout);
    expect(match('もらった表の重複を探して')).toBe(duplicates);
    expect(match('remove the photo background')).toBe(cutout);
    expect(match('スケッチを描いて')).toBeNull();
    expect(match('$media:cutout 画像の背景を消す')).toBeNull();
    expect(createLucaSkillMatcher([cutout, { ...cutout, id: 'studio:isolate' }])('画像の背景を消したい')).toBeNull();
  });
});

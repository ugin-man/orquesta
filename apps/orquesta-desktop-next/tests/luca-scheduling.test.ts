import { describe, expect, test } from 'vitest';
import { createLucaCapabilityMatcher } from '../src/features/conversation/luca-scheduling';
import { readComposerSelection, selectComposerCapability, type ComposerCapability } from '../../../packages/local-core/src/shared/composer-capability';

const schedulingSuggestion = (draft: string, skills: ComposerCapability[]) => createLucaCapabilityMatcher(skills)(draft);

const scheduler = { id: 'a'.repeat(32), kind: 'skill' as const, name: 'Schedule', description: 'Schedule recurring tasks', enabled: true as const };

describe('Luca scheduling suggestion', () => {
  test('recognizes explicit English and Japanese timing intent', () => {
    expect(schedulingSuggestion('Run the report every day at 9', [scheduler])).toEqual(scheduler);
    expect(schedulingSuggestion('毎日9時にレポートを送信して', [scheduler])).toEqual(scheduler);
    expect(schedulingSuggestion('スケ', [scheduler])).toBe(scheduler);
    expect(schedulingSuggestion('sched', [scheduler])).toBe(scheduler);
    expect(schedulingSuggestion('スケッチを描いて', [scheduler])).toBeNull();
    const art = { ...scheduler, id: 'b'.repeat(32), name: 'Asset review' };
    expect(schedulingSuggestion('Asset review please', [scheduler, art])).toBe(art);
  });

  test('fails closed without strong intent or a runtime-enabled scheduling skill', () => {
    expect(schedulingSuggestion('Maybe deal with this later', [scheduler])).toBeNull();
    expect(schedulingSuggestion('Run the report every day at 9', [])).toBeNull();
  });

  test('preserves the draft body when selecting a plugin', () => {
    const plugin = { ...scheduler, id: 'b'.repeat(32), name: 'Cloud Calendar', kind: 'plugin' as const };
    expect(schedulingSuggestion('Open Cloud Calendar', [scheduler, plugin])).toBe(plugin);
    expect(schedulingSuggestion('clo', [scheduler, plugin])).toBe(plugin);
    expect(schedulingSuggestion('来週の予定を確認して', [plugin])).toBe(plugin);
    const text = '  空いている日時を探して\n';
    expect(readComposerSelection(selectComposerCapability(text, plugin)))
      .toMatchObject({ id: plugin.id, kind: 'plugin', label: 'Cloud Calendar', text });
    expect(schedulingSuggestion('$schedule Run the report every day at 9', [scheduler])).toBeNull();
  });

  test('matches an ordinary request to a registered capability and leaves ambiguous drafts alone', () => {
    const cutout = { id: 'c'.repeat(32), kind: 'plugin' as const, name: 'Cutout', description: 'Remove a photo background',
      enabled: true as const, cues: ['画像の背景を消す', '写真から背景を取り除く'] };
    const duplicates = { id: 'd'.repeat(32), kind: 'skill' as const, name: 'Dedupe', description: 'Identify duplicate table rows',
      enabled: true as const, cues: ['表の重複を探す', '重複行を見つける'] };
    const match = createLucaCapabilityMatcher([scheduler, cutout, duplicates]);
    expect(match('画像の背景を消したい')).toBe(cutout);
    expect(match('もらった表の重複を探して')).toBe(duplicates);
    expect(match('remove the photo background')).toBe(cutout);
    expect(match('スケッチを描いて')).toBeNull();
    expect(match('$media:cutout 画像の背景を消す')).toBeNull();
    expect(createLucaCapabilityMatcher([cutout, { ...cutout, id: 'e'.repeat(32) }])('画像の背景を消したい')).toBeNull();
  });
});

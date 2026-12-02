import { Sparkles, X } from 'lucide-react';
import type { EnabledSkillCapability } from '../../domain/models';

interface LucaSchedulingSuggestionProps {
  skill: EnabledSkillCapability;
  locale: 'ja' | 'en';
  onApply(): void;
  onDismiss(): void;
}

export function LucaSchedulingSuggestion({ skill, locale, onApply, onDismiss }: LucaSchedulingSuggestionProps) {
  return <aside className="luca-scheduling-suggestion" aria-label={locale === 'ja' ? 'Lucaからの提案' : 'Suggestion from Luca'}>
    <Sparkles aria-hidden="true" />
    <span><b>Luca</b>{locale === 'ja' ? `${skill.name} をこの指示に使えます` : `Use ${skill.name} for this request?`}</span>
    <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={onApply}>
      {locale === 'ja' ? '使う' : 'Use skill'}
    </button>
    <button type="button" className="luca-scheduling-dismiss" aria-label={locale === 'ja' ? '提案を閉じる' : 'Dismiss suggestion'} onMouseDown={(event) => event.preventDefault()} onClick={onDismiss}><X aria-hidden="true" /></button>
  </aside>;
}

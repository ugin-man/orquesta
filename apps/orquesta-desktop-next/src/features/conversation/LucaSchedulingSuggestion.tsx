import { Sparkles, X } from 'lucide-react';
import type { ComposerCapability } from '../../../../../packages/local-core/src/shared/composer-capability';

interface LucaSchedulingSuggestionProps {
  capability: ComposerCapability;
  locale: 'ja' | 'en';
  onApply(): void;
  onDismiss(): void;
}

export function LucaSchedulingSuggestion({ capability, locale, onApply, onDismiss }: LucaSchedulingSuggestionProps) {
  return <aside className="luca-scheduling-suggestion" aria-label={locale === 'ja' ? 'Lucaからの提案' : 'Suggestion from Luca'}>
    <Sparkles aria-hidden="true" />
    <span>
      <b>Luca</b>{capability.name}
      <small>{capability.kind === 'plugin'
        ? (locale === 'ja' ? 'プラグイン · 導入済み・有効' : 'Plugin · Installed and enabled')
        : (locale === 'ja' ? 'スキル' : 'Skill')}
        {capability.externalAppsReady && (locale === 'ja' ? ' · 外部アプリ利用可' : ' · External app ready')}
        {capability.mcpStatus === 'connected' && (locale === 'ja' ? ' · この会話でMCP接続を確認' : ' · MCP connection observed in this conversation')}
      </small>
    </span>
    <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={onApply}>
      {locale === 'ja' ? '使う' : 'Use'}
    </button>
    <button type="button" className="luca-scheduling-dismiss" aria-label={locale === 'ja' ? '提案を閉じる' : 'Dismiss suggestion'} onMouseDown={(event) => event.preventDefault()} onClick={onDismiss}><X aria-hidden="true" /></button>
  </aside>;
}

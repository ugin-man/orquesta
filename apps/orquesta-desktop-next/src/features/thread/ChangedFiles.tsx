import { ChevronDown } from 'lucide-react';
import { useId, useState, type KeyboardEvent } from 'react';
import type { ConversationActivity, FileActivityChange } from '../../domain/models';
import { fileChangeKindCopy } from '../../presentation/user-copy';
import './changed-files.css';

type FileChangeActivity = Extract<ConversationActivity, { kind: 'file_change' }>;

// The host must resolve and authorize the selected change. The projection path is display text.
export type OpenChangedFile = (source: {
  threadId: string;
  turnId: string;
  targetAgentId: string;
  activityId: string;
  change: FileActivityChange;
}) => void;

function navigateFiles(event: KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const files = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-changed-file]'));
  const index = files.findIndex((file) => file === event.target);
  if (index < 0) return;
  let destination: number;
  switch (event.key) {
    case 'ArrowDown': destination = Math.min(index + 1, files.length - 1); break;
    case 'ArrowUp': destination = Math.max(index - 1, 0); break;
    case 'Home': destination = 0; break;
    case 'End': destination = files.length - 1; break;
    default: return;
  }
  event.preventDefault();
  files[destination].focus();
}

function ChangedFile({ change, locale, onOpen }: {
  change: FileActivityChange;
  locale: 'ja' | 'en';
  onOpen?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const lineCounts = locale === 'ja'
    ? `${change.addedLines} 行追加、${change.removedLines} 行削除`
    : `${change.addedLines} lines added, ${change.removedLines} lines removed`;
  return (
    <div>
      <button
        type="button"
        data-changed-file
        aria-label={change.path}
        aria-description={lineCounts}
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        title={change.path}
        onClick={() => setExpanded((value) => !value)}
      >
        <span>{change.path}</span>
        {change.addedLines > 0 && <b className="is-added">+{change.addedLines}</b>}
        {change.removedLines > 0 && <b className="is-removed">−{change.removedLines}</b>}
        <ChevronDown aria-hidden="true" />
      </button>
      {expanded && (
        <div id={detailsId} className="orquesta-changed-file-details">
          <code>{change.path}</code>
          <small>{fileChangeKindCopy(change.kind, locale)}</small>
          {onOpen && (
            <button type="button" onClick={onOpen}>
              {locale === 'ja' ? 'マップで探す' : 'Find in project map'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function ChangedFiles({ activity, locale, onOpenChangedFile }: {
  activity: FileChangeActivity;
  locale: 'ja' | 'en';
  onOpenChangedFile?: OpenChangedFile;
}) {
  const { changes, changeCount, changesTruncated } = activity.details;
  const omitted = Math.max(0, changeCount - changes.length);
  return (
    <div className="orquesta-changed-files" onKeyDown={navigateFiles}>
      {changes.map((change, index) => (
        <ChangedFile
          key={`${change.path}-${index}`}
          change={change}
          locale={locale}
          onOpen={onOpenChangedFile && (() => onOpenChangedFile({
            threadId: activity.threadId,
            turnId: activity.turnId,
            targetAgentId: activity.targetAgentId,
            activityId: activity.id,
            change,
          }))}
        />
      ))}
      {omitted > 0
        ? <p>{locale === 'ja' ? `ほか ${omitted} 件` : `${omitted} more`}</p>
        : changesTruncated && <p>{locale === 'ja' ? '一部の変更は省略されています' : 'Some changes were omitted'}</p>}
    </div>
  );
}

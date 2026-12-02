import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, File as FileIcon, Folder as FolderIcon } from 'lucide-react';

export interface ProjectFileTreeProps {
  files: Array<{ path: string; kind: 'file' | 'directory' }>;
  locale: 'ja' | 'en';
  projectRoot?: string;
  activityPath?: string;
  clearSearch?(): void;
}

interface Entry {
  name: string;
  path: string;
  directory: boolean;
  children: Map<string, Entry>;
}

const pageSize = 100;

const labels = {
  en: {
    tree: 'Project files',
    file: 'File',
    folder: 'Folder',
    empty: 'No files',
    more: (count: number) => `Show ${count} more`,
  },
  ja: {
    tree: 'プロジェクトのファイル',
    file: 'ファイル',
    folder: 'フォルダー',
    empty: 'ファイルはありません',
    more: (count: number) => `さらに${count}件表示`,
  },
};

function pathParts(rawPath: string): { root: string; names: string[] } {
  const path = rawPath.replace(/\\/g, '/');
  const unc = path.match(/^\/\/([^/]+)\/([^/]+)(?:\/|$)/);
  const drive = path.match(/^[A-Za-z]:\//);
  const root = unc ? `//${unc[1]}/${unc[2]}/` : drive?.[0] ?? (path.startsWith('/') ? '/' : '');
  const rest = path.slice(unc ? unc[0].length : root.length);
  const names = rest.split('/').filter((name) => name !== '' && name !== '.');
  return { root, names };
}

function buildTree(files: ProjectFileTreeProps['files']) {
  const root = new Map<string, Entry>();
  for (const file of files) {
    const { root: pathRoot, names } = pathParts(file.path);
    if (names.includes('..')) continue;
    const parts = pathRoot ? [pathRoot, ...names] : names;

    let children = root;
    let path = '';
    for (const [index, name] of parts.entries()) {
      path = index === 0 || path.endsWith('/') ? path + name : `${path}/${name}`;
      const directory = index < parts.length - 1 || (index === 0 && Boolean(pathRoot))
        || file.kind === 'directory';
      let entry = children.get(name);
      if (!entry) {
        entry = { name, path, directory, children: new Map() };
        children.set(name, entry);
      } else if (directory) {
        entry.directory = true;
      }
      children = entry.children;
    }
  }
  return root;
}

// The activity stream may abbreviate an absolute path to its last four components.
// Search the current inventory, preserving every match when the suffix is ambiguous.
function activityMatches(files: ProjectFileTreeProps['files'], root: string, display: string) {
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(root);
  const normalize = (value: string) => {
    const path = value.replaceAll('\\', '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '')
      .replace(/^(?:%USERPROFILE%|\$HOME)(?=\/|$)/i, '~').replace(/^(?:\.\/)+/, '');
    return windows ? path.toLowerCase() : path;
  };
  const query = normalize(display);
  const shortened = query.startsWith('…/');
  const suffix = shortened ? query.slice(2) : query;
  if (!suffix || suffix.split('/').includes('..')) return [];
  const project = normalize(root).replace(/\/$/, '');
  const homePath = (value: string) => value.replace(windows ? /^[a-z]:\/users\/[^/]+/i : /^\/(?:Users|home)\/[^/]+/, '~');
  return files.filter(file => {
    if (file.kind !== 'file') return false;
    const path = normalize(file.path);
    const full = /^(?:\/|[a-z]:\/|~\/)/i.test(path) ? path : [project, path].filter(Boolean).join('/');
    const candidates = [path, full, homePath(full), full.replace(/^\/+/, '')];
    return candidates.some(candidate => candidate === suffix || (shortened && candidate.endsWith('/' + suffix)));
  });
}

interface ListingProps {
  entries: Map<string, Entry>;
  locale: ProjectFileTreeProps['locale'];
  collator: Intl.Collator;
  revealSingle: boolean;
}

function Listing({ entries, locale, collator, revealSingle }: ListingProps) {
  const [limit, setLimit] = useState(pageSize);
  const revealIndex = limit > pageSize ? limit - pageSize : -1;
  const firstRevealed = useRef<HTMLLIElement>(null);

  const sorted = useMemo(() => Array.from(entries.values()).sort((a, b) => (
    Number(b.directory) - Number(a.directory)
    || collator.compare(a.name, b.name)
    || (a.name < b.name ? -1 : Number(a.name > b.name))
  )), [entries, collator]);

  useLayoutEffect(() => {
    const row = firstRevealed.current;
    if (row) {
      (row.querySelector('button') ?? row).focus();
    }
  }, [revealIndex]);

  const remaining = sorted.length - limit;
  return (
    <ul role="list">
      {sorted.slice(0, limit).map((entry, index) => (
        <li key={entry.path} tabIndex={-1} ref={index === revealIndex ? firstRevealed : undefined}>
          {entry.directory
            ? <Folder entry={entry} locale={locale} collator={collator} revealSingle={revealSingle} />
            : (
              <span className="project-tree-row" title={entry.path} aria-current={revealSingle ? 'location' : undefined} tabIndex={revealSingle ? -1 : undefined}>
                <FileIcon aria-hidden="true" />
                <span className="project-tree-name">{entry.name}</span>
                <span className="sr-only">{labels[locale].file}</span>
              </span>
            )}
        </li>
      ))}
      {remaining > 0 && (
        <li>
          <button
            type="button"
            className="project-tree-row"
            onClick={() => setLimit((shown) => shown + pageSize)}
          >
            {labels[locale].more(Math.min(remaining, pageSize))}
          </button>
        </li>
      )}
    </ul>
  );
}

interface FolderProps {
  entry: Entry;
  locale: ProjectFileTreeProps['locale'];
  collator: Intl.Collator;
  revealSingle: boolean;
}

function Folder({ entry, locale, collator, revealSingle }: FolderProps) {
  const [expanded, setExpanded] = useState(revealSingle);
  const childrenId = useId();
  return (
    <>
      <button
        type="button"
        className="project-tree-row"
        aria-expanded={expanded}
        aria-controls={childrenId}
        title={entry.path}
        onClick={() => setExpanded((open) => !open)}
      >
        <ChevronRight className="tree-chevron" aria-hidden="true" /><FolderIcon aria-hidden="true" />
        <span className="project-tree-name">{entry.name}</span>
        <span className="sr-only">{labels[locale].folder}</span>
      </button>
      <div id={childrenId} hidden={!expanded} className="project-tree-children">
        {expanded && (
          entry.children.size > 0
            ? <Listing entries={entry.children} locale={locale} collator={collator} revealSingle={revealSingle} />
            : <span className="project-tree-row">{labels[locale].empty}</span>
        )}
      </div>
    </>
  );
}

export function ProjectFileTree({ files, locale, projectRoot = '', activityPath, clearSearch }: ProjectFileTreeProps) {
  const visible = useMemo(() => activityPath ? activityMatches(files, projectRoot, activityPath) : files, [files, projectRoot, activityPath]);
  const root = useMemo(() => buildTree(visible), [visible]);
  const collator = useMemo(() => new Intl.Collator(locale, { numeric: true }), [locale]);
  const tree = useRef<HTMLDivElement>(null);
  const unique = activityPath && visible.length === 1 ? visible[0].path : null;
  useLayoutEffect(() => {
    if (activityPath) tree.current?.querySelector<HTMLElement>(unique ? '[aria-current="location"]' : '.project-tree-search button')?.focus();
  }, [activityPath, unique]);

  return (
    <div ref={tree} role="group" aria-label={labels[locale].tree} className="project-file-tree">
      {activityPath && <div className="project-tree-search">
        <code>{activityPath}</code>
        <button type="button" onClick={clearSearch}>{locale === 'ja' ? '全ファイルを表示' : 'Show all files'}</button>
      </div>}
      {root.size > 0
        ? <Listing key={unique ?? ''} entries={root} locale={locale} collator={collator} revealSingle={Boolean(unique)} />
        : <span className="project-tree-row">{activityPath
          ? (locale === 'ja' ? '現在の一覧に一致するファイルはありません。' : 'No matching file in the current inventory.')
          : labels[locale].empty}</span>}
    </div>
  );
}

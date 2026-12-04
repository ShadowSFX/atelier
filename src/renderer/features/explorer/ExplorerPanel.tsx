import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowDownload16Regular,
  ArrowSync16Regular,
  ArrowUp16Regular,
  ArrowUpload16Regular,
  ChevronDown12Regular,
  ChevronDown16Regular,
  ChevronRight12Regular,
  Delete16Regular,
  Dismiss16Regular,
  Document16Regular,
  Eye16Regular,
  EyeOff16Regular,
  Folder16Regular,
  FolderAdd16Regular,
  FolderArrowRight16Regular,
  FolderLink16Regular,
  FolderOpen16Regular,
  HardDrive16Regular,
  Home16Regular,
  Link16Regular,
  Open16Regular,
  Rename16Regular,
} from '@fluentui/react-icons';
import { formatBytes, type FsEntry, type FsListing } from '@shared/files';
import { cx, IconButton } from '../../components/Button';
import { api } from '../../lib/api';
import { openMenu, useApp, useT, type MenuEntry } from '../../state/app';
import {
  deleteEntries,
  download,
  dragEndedOutside,
  endDrag,
  entryOf,
  followProject,
  HOST_PATH_MIME,
  hostRoots,
  newFolder,
  openEntry,
  parentOf,
  pickAndUpload,
  refresh,
  renameEntry,
  rootToProject,
  rootToTerminal,
  select,
  setHidden,
  setRoot,
  showLocal,
  startDragOut,
  takeExplorerDrop,
  targetFolder,
  terminalFolder,
  toggleExplorer,
  toggleFolder,
  upload,
  useExplorer,
} from '../../state/explorer';
import { useWorkspace } from '../../state/workspace';
import { TransferList } from './TransferList';
import s from './Explorer.module.css';

type Row =
  | { kind: 'entry'; entry: FsEntry; depth: number }
  | { kind: 'note'; key: string; text: string; depth: number };

/** The tree as rows on screen: open folders' entries under them (listed on demand). */
function flatten(
  root: string,
  listings: Record<string, FsListing>,
  expanded: Record<string, true>,
  loading: Record<string, true>,
  t: ReturnType<typeof useT>,
): Row[] {
  const out: Row[] = [];
  const walk = (dir: string, depth: number) => {
    const l = listings[dir];
    if (!l) {
      if (loading[dir]) out.push({ kind: 'note', key: `${dir}#l`, text: t('explorer.loading'), depth });
      return;
    }
    if (l.error) {
      out.push({
        kind: 'note',
        key: `${dir}#e`,
        text: l.error === 'missing' ? t('files.missing') : t('files.denied'),
        depth,
      });
      return;
    }
    if (l.entries.length === 0 && depth > 0)
      out.push({ kind: 'note', key: `${dir}#0`, text: t('explorer.empty'), depth });
    for (const e of l.entries) {
      out.push({ kind: 'entry', entry: e, depth });
      if (e.dir && expanded[e.path]) walk(e.path, depth + 1);
    }
    if (l.truncated)
      out.push({ kind: 'note', key: `${dir}#t`, text: t('files.truncated', l.entries.length), depth });
  };
  walk(root, 0);
  return out;
}

export function ExplorerPanel() {
  const t = useT();
  const host = useApp((a) => a.host);
  const hidden = useApp((a) => a.settings.explorerHidden);
  const project = useWorkspace((ws) => ws.projects.find((p) => p.id === ws.activeProjectId) ?? null);
  // Only what the tree shows: transfer progress (several times a second) must not redraw every row.
  const { root, rootKind, expanded, listings, loading, selected, focus, dropTarget } = useExplorer(
    useShallow((x) => ({
      root: x.root,
      rootKind: x.rootKind,
      expanded: x.expanded,
      listings: x.listings,
      loading: x.loading,
      selected: x.selected,
      focus: x.focus,
      dropTarget: x.dropTarget,
    })),
  );
  const treeRef = useRef<HTMLDivElement>(null);
  const [treeDrop, setTreeDrop] = useState(false);

  // The tree follows the active project (and its folder, if it moved).
  useEffect(() => {
    followProject();
    const st = useExplorer.getState();
    if (project && st.rootKind === 'project' && st.root !== project.path) setRoot(project.path, 'project');
  }, [project?.id, project?.path]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(
    () => (root ? flatten(root, listings, expanded, loading, t) : []),
    [root, listings, expanded, loading, t],
  );
  const order = useMemo(() => rows.flatMap((r) => (r.kind === 'entry' ? [r.entry.path] : [])), [rows]);
  const remote = host.remote;
  const rootListing = root ? listings[root] : undefined;

  // ───────────── Menus ─────────────

  const uploadItems = (dest: string): MenuEntry[] => [
    {
      label: remote ? t('explorer.uploadFiles') : t('explorer.copyHere'),
      icon: <ArrowUpload16Regular />,
      run: () => void pickAndUpload('files', dest),
    },
    {
      label: remote ? t('explorer.uploadFolder') : t('explorer.copyFolderHere'),
      icon: <FolderArrowRight16Regular />,
      run: () => void pickAndUpload('folder', dest),
    },
  ];

  const rowMenu = (e: FsEntry, x: number, y: number) => {
    const sel = selected.includes(e.path) ? selected : [e.path];
    if (!selected.includes(e.path)) select(e.path, 'one');
    const folder = e.dir ? e.path : (parentOf(e.path) ?? root!);
    const items: MenuEntry[] = [];
    if (remote)
      items.push({
        label: t('explorer.download'),
        icon: <ArrowDownload16Regular />,
        run: () => void download(sel),
      });
    else {
      items.push({ label: t('explorer.open'), icon: <Open16Regular />, run: () => openEntry(e) });
      items.push({
        label: t('explorer.reveal'),
        icon: <FolderOpen16Regular />,
        run: () => showLocal(e.path),
      });
    }
    items.push('separator', ...uploadItems(folder), {
      label: t('files.newFolder'),
      icon: <FolderAdd16Regular />,
      run: () => void newFolder(folder),
    });
    items.push(
      'separator',
      {
        label: t('explorer.rename'),
        icon: <Rename16Regular />,
        shortcut: 'F2',
        disabled: sel.length !== 1,
        run: () => void renameEntry(e.path),
      },
      {
        label: t('explorer.delete'),
        icon: <Delete16Regular />,
        shortcut: t('explorer.delKey'),
        danger: true,
        run: () => void deleteEntries(sel),
      },
      'separator',
      { label: t('explorer.refresh'), icon: <ArrowSync16Regular />, run: () => void refresh() },
    );
    openMenu(x, y, items);
  };

  const rootMenu = async (x: number, y: number) => {
    const roots = await hostRoots().catch(() => []);
    const term = terminalFolder();
    const items: MenuEntry[] = [];
    if (project)
      items.push({
        label: t('explorer.rootProject'),
        icon: <Folder16Regular />,
        checked: rootKind === 'project',
        run: rootToProject,
      });
    if (term && term !== project?.path)
      items.push({
        label: t('explorer.rootTerminal'),
        icon: <FolderArrowRight16Regular />,
        run: rootToTerminal,
      });
    if (rootListing?.parent) {
      const up = rootListing.parent;
      items.push({ label: t('files.up'), icon: <ArrowUp16Regular />, run: () => setRoot(up) });
    }
    if (items.length) items.push('separator');
    for (const r of roots)
      items.push({
        label: r.kind === 'drive' ? r.name : `${r.name}  ${r.path}`,
        icon:
          r.kind === 'drive' ? (
            <HardDrive16Regular />
          ) : r.kind === 'home' ? (
            <Home16Regular />
          ) : (
            <Folder16Regular />
          ),
        run: () => setRoot(r.path),
      });
    openMenu(x, y, items);
  };

  // ───────────── Keyboard ─────────────

  const onKey = (e: React.KeyboardEvent) => {
    if (e.target !== treeRef.current) return;
    const cur = focus && order.includes(focus) ? focus : null;
    const i = cur ? order.indexOf(cur) : -1;
    const entry = cur ? entryOf(cur) : null;
    const move = (to: number) => {
      const p = order[Math.max(0, Math.min(order.length - 1, to))];
      if (p) {
        select(p, e.shiftKey ? 'range' : 'one', order);
        document.getElementById(rowId(p))?.scrollIntoView({ block: 'nearest' });
      }
    };
    switch (e.key) {
      case 'ArrowDown':
        move(i + 1);
        break;
      case 'ArrowUp':
        move(i < 0 ? 0 : i - 1);
        break;
      case 'Home':
        move(0);
        break;
      case 'End':
        move(order.length - 1);
        break;
      case 'ArrowRight':
        if (entry?.dir) {
          if (!expanded[entry.path]) toggleFolder(entry.path, true);
          else move(i + 1);
        }
        break;
      case 'ArrowLeft':
        if (entry?.dir && expanded[entry.path]) toggleFolder(entry.path, false);
        else if (entry) {
          const parent = parentOf(entry.path);
          if (parent && parent !== root) move(order.indexOf(parent));
        }
        break;
      case 'Enter':
        if (entry) openEntry(entry);
        break;
      case 'F2':
        if (selected.length === 1) void renameEntry(selected[0]!);
        break;
      case 'Delete':
        if (selected.length) void deleteEntries(selected);
        break;
      case 'a':
        if (!e.ctrlKey) return;
        useExplorer.setState({ selected: order });
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  // ───────────── Drops from this computer ─────────────

  const isOsDrag = (e: React.DragEvent) =>
    e.dataTransfer.types.includes('Files') && !e.dataTransfer.types.includes(HOST_PATH_MIME);

  const dropOver = (e: React.DragEvent, target: string | null) => {
    if (!isOsDrag(e) || !target) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    if (useExplorer.getState().dropTarget !== target) useExplorer.setState({ dropTarget: target });
  };
  const drop = (e: React.DragEvent, target: string | null) => {
    if (!isOsDrag(e) || !target) return;
    e.preventDefault();
    e.stopPropagation();
    useExplorer.setState({ dropTarget: null });
    setTreeDrop(false);
    // The explorer's own drag (the system's, carrying the item or its copy here) dropped back on it: nothing to do.
    if (takeExplorerDrop(e.dataTransfer)) return;
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    if (paths.length) void upload(paths, target);
  };

  const header = (
    <div className={s.header}>
      <span className={s.title}>
        {t('explorer.title')}
        {remote && <span className={s.host}>{t('explorer.on', host.name)}</span>}
      </span>
      <IconButton label={t('explorer.goTerminal')} size="sm" onClick={rootToTerminal}>
        <FolderArrowRight16Regular />
      </IconButton>
      <IconButton
        label={remote ? t('explorer.upload') : t('explorer.copyHere')}
        size="sm"
        disabled={!root}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const dest = targetFolder();
          if (dest) openMenu(r.left, r.bottom + 4, uploadItems(dest));
        }}
      >
        <ArrowUpload16Regular />
      </IconButton>
      <IconButton
        label={t('files.newFolder')}
        size="sm"
        disabled={!root}
        onClick={() => {
          const dest = targetFolder();
          if (dest) void newFolder(dest);
        }}
      >
        <FolderAdd16Regular />
      </IconButton>
      <IconButton label={t('explorer.refresh')} size="sm" disabled={!root} onClick={() => void refresh()}>
        <ArrowSync16Regular />
      </IconButton>
      <IconButton label={t('explorer.showHidden')} size="sm" on={hidden} onClick={() => setHidden(!hidden)}>
        {hidden ? <Eye16Regular /> : <EyeOff16Regular />}
      </IconButton>
      <IconButton label={t('common.close')} size="sm" onClick={() => toggleExplorer(false)}>
        <Dismiss16Regular />
      </IconButton>
    </div>
  );

  if (!project && !root)
    return (
      <aside className={s.panel} aria-label={t('explorer.title')}>
        {header}
        <div className={s.empty}>{t('explorer.noProject')}</div>
        <TransferList />
      </aside>
    );

  return (
    <aside className={s.panel} aria-label={t('explorer.title')}>
      {header}
      <div className={s.rootBar}>
        <button
          type="button"
          className={s.rootButton}
          title={root ?? ''}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            void rootMenu(r.left, r.bottom + 4);
          }}
        >
          <Folder16Regular className={s.folderIcon} />
          {/* rtl cuts the start; the bidi isolate keeps the path itself left to right. */}
          <span className={s.rootPath}>
            <bdi>{root}</bdi>
          </span>
          <ChevronDown16Regular />
        </button>
      </div>
      <div
        ref={treeRef}
        className={cx(s.tree, treeDrop && s.treeDrop)}
        role="tree"
        aria-multiselectable="true"
        aria-label={root ?? ''}
        tabIndex={0}
        onKeyDown={onKey}
        onContextMenu={(e) => {
          if (e.target !== e.currentTarget || !root) return;
          e.preventDefault();
          openMenu(e.clientX, e.clientY, [
            ...uploadItems(root),
            { label: t('files.newFolder'), icon: <FolderAdd16Regular />, run: () => void newFolder(root) },
            'separator',
            { label: t('explorer.refresh'), icon: <ArrowSync16Regular />, run: () => void refresh() },
          ]);
        }}
        onDragOver={(e) => {
          if (!isOsDrag(e) || !root) return;
          dropOver(e, root);
          if (useExplorer.getState().dropTarget === root) setTreeDrop(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setTreeDrop(false);
          useExplorer.setState({ dropTarget: null });
        }}
        onDrop={(e) => drop(e, root)}
      >
        {rows.map((r) =>
          r.kind === 'note' ? (
            <div key={r.key} className={s.note} style={{ paddingLeft: 34 + r.depth * 12 }}>
              {r.text}
            </div>
          ) : (
            <EntryRow
              key={r.entry.path}
              entry={r.entry}
              depth={r.depth}
              open={!!expanded[r.entry.path]}
              selected={selected.includes(r.entry.path)}
              focused={focus === r.entry.path}
              drop={dropTarget === r.entry.path}
              onSelect={(mode) => select(r.entry.path, mode, order)}
              onMenu={(x, y) => rowMenu(r.entry, x, y)}
              onDragOver={(e) => {
                const target = r.entry.dir ? r.entry.path : (parentOf(r.entry.path) ?? root);
                // A file in the root: the whole tree is where it goes.
                setTreeDrop(isOsDrag(e) && target === root);
                dropOver(e, target);
              }}
              onDrop={(e) => drop(e, r.entry.dir ? r.entry.path : (parentOf(r.entry.path) ?? root))}
            />
          ),
        )}
        {rootListing && !rootListing.error && rootListing.entries.length === 0 && (
          <div className={s.empty}>{t('explorer.empty')}</div>
        )}
      </div>
      <TransferList />
    </aside>
  );
}

const rowId = (path: string) => `xr-${encodeURIComponent(path)}`;

function EntryRow({
  entry: e,
  depth,
  open,
  selected,
  focused,
  drop,
  onSelect,
  onMenu,
  onDragOver,
  onDrop,
}: {
  entry: FsEntry;
  depth: number;
  open: boolean;
  selected: boolean;
  focused: boolean;
  drop: boolean;
  onSelect: (mode: 'one' | 'toggle' | 'range') => void;
  onMenu: (x: number, y: number) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
}) {
  const t = useT();
  const tip = [
    e.name,
    !e.dir && e.size !== undefined ? t('explorer.size', formatBytes(e.size)) : '',
    e.mtimeMs ? t('explorer.modified', new Date(e.mtimeMs).toLocaleString()) : '',
    e.link ? t('explorer.link') : '',
  ]
    .filter(Boolean)
    .join('\n');
  const icon = e.dir ? (
    e.link ? (
      <FolderLink16Regular className={s.folderIcon} />
    ) : open ? (
      <FolderOpen16Regular className={s.folderIcon} />
    ) : (
      <Folder16Regular className={s.folderIcon} />
    )
  ) : e.link ? (
    <Link16Regular className={s.icon} />
  ) : (
    <Document16Regular className={s.icon} />
  );
  return (
    <div
      id={rowId(e.path)}
      className={cx(
        s.row,
        selected && s.selected,
        focused && s.focus,
        drop && s.dropTarget,
        e.hidden && s.hiddenEntry,
      )}
      style={{ paddingLeft: 4 + depth * 12 }}
      role="treeitem"
      aria-selected={selected}
      aria-expanded={e.dir ? open : undefined}
      aria-level={depth + 1}
      title={tip}
      draggable
      onClick={(ev) => {
        onSelect(ev.shiftKey ? 'range' : ev.ctrlKey || ev.metaKey ? 'toggle' : 'one');
        // A click on a folder's chevron opens it.
        if (e.dir && (ev.target as HTMLElement).closest(`.${s.chevron}`)) toggleFolder(e.path);
      }}
      onDoubleClick={() => openEntry(e)}
      onContextMenu={(ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        onMenu(ev.clientX, ev.clientY);
      }}
      onDragStart={(ev) => {
        if (!selected) onSelect('one');
        if (startDragOut(e)) {
          // The system's drag takes over (the file itself, or its copy here).
          ev.preventDefault();
          return;
        }
        ev.dataTransfer.setData(HOST_PATH_MIME, e.path);
        ev.dataTransfer.effectAllowed = 'copy';
      }}
      onDragEnd={(ev) => {
        const outside =
          ev.dataTransfer.dropEffect === 'none' &&
          (ev.screenX < window.screenX ||
            ev.screenY < window.screenY ||
            ev.screenX > window.screenX + window.outerWidth ||
            ev.screenY > window.screenY + window.outerHeight);
        if (outside) dragEndedOutside(e);
        else endDrag();
      }}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <span className={s.chevron}>
        {e.dir ? open ? <ChevronDown12Regular /> : <ChevronRight12Regular /> : null}
      </span>
      {icon}
      <span className={s.name}>{e.name}</span>
      {!e.dir && e.size !== undefined && <span className={s.meta}>{formatBytes(e.size)}</span>}
    </div>
  );
}

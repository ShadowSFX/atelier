import { refuseLocalFolder, revealFolder } from '../../state/files';
import { toggleExplorer } from '../../state/explorer';
import { HostChip } from '../remote/HostChip';
import {
  Add16Regular,
  Delete16Regular,
  Dismiss12Regular,
  Folder16Regular,
  FolderOpen16Regular,
  PanelRight16Regular,
  Rename16Regular,
  Search16Regular,
  Settings16Regular,
} from '@fluentui/react-icons';
import { useState } from 'react';
import { projectClaudeState, type ProjectClaudeState } from '@shared/claude';
import type { Project } from '@shared/workspace';
import { cx, IconButton } from '../../components/Button';
import { CLAUDE_LABEL, ClaudeGlyph } from '../../components/ClaudeGlyph';
import { Logo } from '../../components/Logo';
import { LIBRARY_DRAG } from '../library/ProjectCard';
import {
  activeMove,
  moveError,
  moveFraction,
  moveStatusText,
  openLibrary,
  toggleLibrary,
  useLibrary,
  useLibraryView,
  useMoves,
} from '../../state/library';
import { ColorSwatches } from '../../components/Overlays';
import { api } from '../../lib/api';
import { openMenu, promptDialog, t, useApp, useT } from '../../state/app';
import { useRuntime } from '../../state/runtime';
import {
  activateProject,
  addProject,
  closeProject,
  moveProject,
  openFromLibrary,
  pickAndAddProject,
  renameProject,
  setProjectColor,
  useWorkspace,
} from '../../state/workspace';
import { TabStrip } from './TabStrip';
import s from './TitleBar.module.css';

const PROJECT_DRAG = 'application/x-atelier-project';
/** What may be dropped on the tabs (a tab, a library card, a folder): it scrolls the strip over an arrow. */
const DRAG_TYPES = [PROJECT_DRAG, LIBRARY_DRAG, 'Files'];

function projectMenu(p: Project, x: number, y: number): void {
  openMenu(x, y, [
    {
      label: t('projects.rename'),
      icon: <Rename16Regular />,
      run: () =>
        void promptDialog({ title: t('projects.rename'), value: p.name, ok: t('common.rename') }).then(
          (name) => name && renameProject(p.id, name),
        ),
    },
    {
      label: t('projects.color'),
      custom: <ColorSwatches value={p.color} onPick={(c) => setProjectColor(p.id, c)} />,
    },
    {
      label: t('projects.reveal'),
      icon: <FolderOpen16Regular />,
      run: () => revealFolder(p.path),
    },
    'separator',
    {
      label: t('projects.close'),
      icon: <Dismiss12Regular />,
      run: () => void closeProject(p.id),
    },
    {
      label: t('projects.closeForget'),
      icon: <Delete16Regular />,
      danger: true,
      run: () => void closeProject(p.id, { forget: true }),
    },
  ]);
}

/** Whether a background project printed output since it was last shown (Claude's state has its own glyph). */
function useActivity(p: Project, active: boolean): boolean {
  return useRuntime((st) => !active && p.terminals.some((x) => st.terminals[x.id]?.activity));
}

/** The most urgent state among the project's Claude sessions (waiting > busy > done), on every tab. */
function useClaudeState(p: Project): ProjectClaudeState | null {
  return useRuntime((st) => projectClaudeState(p.terminals.map((x) => st.claude[x.id]?.state)));
}

/** A move of the project on its tab: a bar along the bottom edge (amber while it waits, red once it failed). */
function TabMove({ id }: { id: string }) {
  const p = useMoves((m) => m[id]);
  if (!p || p.phase === 'done' || p.phase === 'cancelled') return null;
  const fraction = moveFraction(p);
  const kind = p.phase === 'failed' ? s.moveFailed : p.phase === 'blocked' ? s.moveBlocked : undefined;
  return (
    <span
      className={cx(s.moveBar, fraction === null && !kind && s.moveIndeterminate, kind)}
      aria-hidden="true"
    >
      <span style={{ width: `${(kind ? 1 : (fraction ?? 1)) * 100}%` }} />
    </span>
  );
}

/** The tab's tooltip line for a move of its project. */
function useMoveTip(id: string): string | null {
  const p = useMoves((m) => m[id]);
  useT();
  if (!p || p.phase === 'done' || p.phase === 'cancelled') return null;
  return p.phase === 'failed' ? `${t('move.pFailed')}: ${moveError(p.error)}` : moveStatusText(p);
}

function ProjectTab({
  p,
  active,
  index,
  dropBefore,
  onDropIndex,
}: {
  p: Project;
  active: boolean;
  index: number;
  dropBefore: boolean;
  onDropIndex: (i: number | null) => void;
}) {
  const tr = useT();
  const activity = useActivity(p, active);
  const claude = useClaudeState(p);
  const moveTip = useMoveTip(p.id);
  return (
    <div
      role="tab"
      aria-selected={active}
      tabIndex={0}
      title={[p.path, claude ? tr('claude.tip', tr(CLAUDE_LABEL[claude])) : null, moveTip]
        .filter((x): x is string => !!x)
        .join('\n')}
      data-claude-state={claude ?? undefined}
      className={cx(s.tab, active && s.active, dropBefore && s.dropBefore)}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(PROJECT_DRAG, p.id);
        e.dataTransfer.effectAllowed = 'move';
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(PROJECT_DRAG) && !e.dataTransfer.types.includes(LIBRARY_DRAG))
          return;
        e.preventDefault();
        const r = e.currentTarget.getBoundingClientRect();
        onDropIndex(e.clientX < r.left + r.width / 2 ? index : index + 1);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        activateProject(p.id);
        openLibrary(false);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        activateProject(p.id);
        openLibrary(false);
      }}
      onAuxClick={(e) => e.button === 1 && void closeProject(p.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        projectMenu(p, e.clientX, e.clientY);
      }}
    >
      {p.color && <span className={s.stripe} style={{ background: p.color }} />}
      <span className={s.tabIcon}>
        {claude ? <ClaudeGlyph state={claude} className={s.claudeGlyph} /> : <Folder16Regular />}
        {/* A working session always prints: the output dot would only blur Claude's glyph (and look like waiting). */}
        {activity && !claude && <span className={s.dot} />}
      </span>
      <span className={s.name}>{p.name}</span>
      <IconButton
        label={tr('projects.close')}
        size="sm"
        className={s.close}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => void closeProject(p.id)}
      >
        <Dismiss12Regular />
      </IconButton>
      <TabMove id={p.id} />
    </div>
  );
}

/** The library button tells about moves from anywhere: a bar while one runs, a red dot once one failed. */
function LibraryMoves() {
  const move = useMoves(activeMove);
  const failed = useMoves((m) => Object.values(m).some((p) => p.phase === 'failed'));
  if (move) {
    const fraction = moveFraction(move);
    const blocked = move.phase === 'blocked';
    return (
      <span
        className={cx(
          s.moveBar,
          s.brandBar,
          fraction === null && !blocked && s.moveIndeterminate,
          blocked && s.moveBlocked,
        )}
        aria-hidden="true"
      >
        <span style={{ width: `${(blocked ? 1 : (fraction ?? 1)) * 100}%` }} />
      </span>
    );
  }
  return failed ? <span className={s.brandDot} aria-hidden="true" /> : null;
}

function useLibraryTip(): string {
  const tr = useT();
  const move = useMoves(activeMove);
  const failed = useMoves((m) => Object.values(m).find((p) => p.phase === 'failed') ?? null);
  const name = useLibrary((l) => {
    const id = (move ?? failed)?.entryId;
    return l.entries.find((e) => e.id === id)?.name ?? '';
  });
  const base = `${tr('library.title')} (Ctrl+Shift+L)`;
  if (move) return `${base}\n${tr('move.libraryTip', name, moveStatusText(move))}`;
  if (failed) return `${base}\n${tr('move.failed', name, moveError(failed.error))}`;
  return base;
}

export function TitleBar() {
  const t = useT();
  const projects = useWorkspace((w) => w.projects);
  const activeId = useWorkspace((w) => w.activeProjectId);
  const library = useLibraryView((v) => v.open);
  const explorerOpen = useApp((a) => a.settings.explorerOpen);
  const remote = useApp((a) => a.host.remote);
  const active = projects.find((p) => p.id === activeId);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const libraryTip = useLibraryTip();

  const onDrop = (e: React.DragEvent) => {
    const id = e.dataTransfer.getData(PROJECT_DRAG);
    const fromLibrary = e.dataTransfer.getData(LIBRARY_DRAG);
    if (id && dropIndex !== null) {
      const from = projects.findIndex((p) => p.id === id);
      moveProject(id, from < dropIndex ? dropIndex - 1 : dropIndex);
    } else if (fromLibrary) {
      // A library card dropped on the tabs opens there (or moves its tab there when it is already open).
      void openFromLibrary(fromLibrary, dropIndex ?? projects.length);
    } else {
      // A folder dropped from the file manager becomes a project (one of this computer's: only when working here).
      if (e.dataTransfer.files.length && refuseLocalFolder()) return setDropIndex(null);
      for (const f of e.dataTransfer.files) {
        const path = api.pathForFile(f);
        if (path) void addProject(path);
      }
    }
    setDropIndex(null);
  };

  return (
    <header
      className={s.bar}
      onDragOver={(e) => {
        if (
          e.dataTransfer.types.includes(PROJECT_DRAG) ||
          e.dataTransfer.types.includes(LIBRARY_DRAG) ||
          e.dataTransfer.types.includes('Files')
        ) {
          e.preventDefault();
          // Over the empty part of the bar (or of the strip): the end of the tabs.
          const over = e.target as HTMLElement;
          if (
            e.dataTransfer.types.includes(LIBRARY_DRAG) &&
            (over === e.currentTarget || over.dataset.dropEnd !== undefined)
          )
            setDropIndex(projects.length);
        }
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDropIndex(null)}
      onDrop={onDrop}
    >
      <button
        type="button"
        className={cx(s.brand, library && s.brandOn)}
        title={libraryTip}
        aria-label={t('library.title')}
        aria-pressed={library}
        onClick={toggleLibrary}
      >
        <Logo />
        <LibraryMoves />
      </button>
      <TabStrip activeId={library ? null : activeId} count={projects.length} dragTypes={DRAG_TYPES}>
        {projects.map((p, i) => (
          <ProjectTab
            key={p.id}
            p={p}
            index={i}
            active={p.id === activeId && !library}
            dropBefore={dropIndex === i}
            onDropIndex={setDropIndex}
          />
        ))}
        {dropIndex === projects.length && (
          <span
            className={s.dropBefore}
            style={{ position: 'relative', flex: 'none', width: 0, height: 22 }}
          />
        )}
      </TabStrip>
      <IconButton
        label={`${t('projects.add')} (Ctrl+Shift+O)`}
        className={s.add}
        onClick={() => void pickAndAddProject()}
      >
        <Add16Regular />
      </IconButton>
      <div className={s.spacer} data-drop-end="" />
      <button
        type="button"
        className={s.search}
        aria-label={t('titlebar.search')}
        title={`${t('titlebar.search')} (Ctrl+Shift+P)`}
        onClick={() => useApp.setState({ paletteOpen: true })}
      >
        <Search16Regular />
        <span className={s.searchText}>{t('titlebar.search')}</span>
        <span className={s.kbd}>Ctrl Shift P</span>
      </button>
      <div className={s.tools}>
        <HostChip />
        {/* This computer's file manager: only when the window shows this computer's host. */}
        {!library && !remote && active && (
          <IconButton label={t('projects.reveal')} onClick={() => revealFolder(active.path)}>
            <FolderOpen16Regular />
          </IconButton>
        )}
        {!library && (
          <IconButton label={t('explorer.toggle')} on={explorerOpen} onClick={() => toggleExplorer()}>
            <PanelRight16Regular />
          </IconButton>
        )}
        <IconButton
          label={`${t('settings.title')} (Ctrl+,)`}
          onClick={() => useApp.setState({ settingsOpen: true })}
        >
          <Settings16Regular />
        </IconButton>
      </div>
    </header>
  );
}

import { create } from 'zustand';
import {
  closeColumn as closeColumnOp,
  dropTerminal as dropTerminalOp,
  EMPTY_WORKSPACE,
  pathIdentity,
  removeTerminalFromLayout,
  resizeColumns as resizeColumnsOp,
  showTerminal,
  splitRight,
  type DropSide,
  type Project,
  type ProjectLayout,
  type TerminalSpec,
  type Workspace,
} from '@shared/workspace';
import { MAX_COLUMNS } from '@shared/constants';
import type { LibraryEntry } from '@shared/library';
import { isSessionId, launcher, type LauncherId } from '@shared/launchers';
import { applyWorkspaceOps, diffWorkspace, withViewState, type WorkspaceOp } from '@shared/workspaceSync';
import { api } from '../lib/api';
import { pickHostFolder } from './files';
import { disposeTerminal, focusTerminal, startTerminal } from '../terminal/registry';
import { confirmDialog, t, toast, useApp } from './app';
import { entryById, op, openLibrary, useLibrary } from './library';

export const useWorkspace = create<Workspace>(() => EMPTY_WORKSPACE);

export const newId = (prefix: string) => prefix + crypto.randomUUID().replace(/-/g, '').slice(0, 16);

// ───────────── Selectors ─────────────

export function activeProject(ws: Workspace = useWorkspace.getState()): Project | null {
  return ws.projects.find((p) => p.id === ws.activeProjectId) ?? null;
}

export function findTerminal(
  id: string,
  ws: Workspace = useWorkspace.getState(),
): { project: Project; terminal: TerminalSpec } | null {
  for (const project of ws.projects) {
    const terminal = project.terminals.find((t) => t.id === id);
    if (terminal) return { project, terminal };
  }
  return null;
}

/** The terminal in the focused column of the active project. */
export function focusedTerminalId(ws: Workspace = useWorkspace.getState()): string | null {
  const p = activeProject(ws);
  return p?.layout.columns[p.layout.active]?.terminalId ?? null;
}

// ───────────── Mutations ─────────────

function updateProject(id: string, fn: (p: Project) => Project): void {
  useWorkspace.setState((ws) => ({ projects: ws.projects.map((p) => (p.id === id ? fn(p) : p)) }));
}

function setLayout(projectId: string, fn: (l: ProjectLayout, p: Project) => ProjectLayout): void {
  updateProject(projectId, (p) => ({ ...p, layout: fn(p.layout, p) }));
}

/** Starts the shells of a project (terminals of other projects start when their project is first opened). */
function startProject(project: Project): void {
  for (const term of project.terminals) startTerminal(term.id);
}

// ───────────── Sync with the host ─────────────
// The host owns the workspace. This window edits its copy right away and sends what changed since the last
// workspace the host confirmed (`base`); a workspace from the host (another view's change, or what the host found
// out) replaces the copy, with this window's unconfirmed changes put back on top (shared/workspaceSync).

let base: Workspace = EMPTY_WORKSPACE;
let baseRev = -1;
let pushTimer = 0;
/** This window switched tabs: the host remembers it (sent with the changes, after a new project's own op). */
let activeChanged = false;

/** Changes reach the host on the next tick (the host decides on them: a name locked by hand, a closed terminal). */
function schedulePush(): void {
  if (!pushTimer) pushTimer = window.setTimeout(() => void saveWorkspaceNow(), 0);
}

function onHostWorkspace(ws: Workspace, rev: number): void {
  if (rev <= baseRev) return;
  const local = useWorkspace.getState();
  const pending = diffWorkspace(base, local);
  base = ws;
  baseRev = rev;
  adopting = true;
  try {
    useWorkspace.setState(withViewState(applyWorkspaceOps(ws, pending), local), true);
  } finally {
    adopting = false;
  }
}

/** A workspace from the host is being put in place (not this window's own change). */
let adopting = false;

/** Sends this window's changes to the host (now: before quitting, after a move). */
export async function saveWorkspaceNow(): Promise<void> {
  clearTimeout(pushTimer);
  pushTimer = 0;
  const local = useWorkspace.getState();
  const ops: WorkspaceOp[] = diffWorkspace(base, local);
  // The tab this window shows is its own; the host only remembers it as the one to open first.
  if (activeChanged) ops.push({ op: 'active', projectId: local.activeProjectId });
  activeChanged = false;
  if (ops.length) await api.invoke('workspace:apply', ops);
}

export async function loadWorkspace(): Promise<void> {
  api.on('workspace:changed', onHostWorkspace);
  const { ws, rev } = await api.invoke('workspace:load');
  if (rev > baseRev) {
    base = ws;
    baseRev = rev;
    useWorkspace.setState(ws, true);
  }
  useWorkspace.subscribe((s, prev) => {
    if (s.activeProjectId !== prev.activeProjectId && !adopting) activeChanged = true;
    schedulePush();
  });
  const p = activeProject();
  if (p) startProject(p);
  api.on('app:open-project', (path) => void addProject(path));
}

export function activateProject(id: string): void {
  const project = useWorkspace.getState().projects.find((p) => p.id === id);
  if (!project) return;
  useWorkspace.setState({ activeProjectId: id });
  startProject(project);
  const focused = focusedTerminalId();
  if (focused) focusTerminal(focused);
}

/** Adds a folder to the library (if it isn't there yet) and opens it as a tab. */
export async function addProject(path: string, atIndex?: number): Promise<void> {
  const info = await api.invoke('fs:info', path);
  if (!info.exists || !info.isDirectory) {
    toast(info.exists ? t('projects.notFolder') : t('projects.missing', path), 'error');
    return;
  }
  const key = pathIdentity(path);
  const existing = useWorkspace.getState().projects.find((p) => pathIdentity(p.path) === key);
  if (existing) {
    activateProject(existing.id);
    useApp.setState({ paletteOpen: false });
    openLibrary(false);
    return;
  }
  const [entry] = await api.invoke('library:add', [path]);
  if (!entry) {
    toast(t('projects.missing', path), 'error');
    return;
  }
  await openFromLibrary(entry.id, atIndex, entry);
}

/**
 * Opens a library project as a tab (at `atIndex`, else at the end). A project closed before comes back with its
 * terminals (same ids: their screens and Claude sessions are restored); a new one starts with a shell.
 */
export async function openFromLibrary(id: string, atIndex?: number, known?: LibraryEntry): Promise<void> {
  openLibrary(false);
  const ws = useWorkspace.getState();
  if (ws.projects.some((p) => p.id === id)) {
    if (atIndex !== undefined) {
      const from = ws.projects.findIndex((p) => p.id === id);
      moveProject(id, from < atIndex ? atIndex - 1 : atIndex);
    }
    activateProject(id);
    return;
  }
  const entry = entryById(id) ?? known ?? null;
  if (!entry) return;
  const info = await api.invoke('fs:info', entry.path);
  if (!info.exists || !info.isDirectory) {
    toast(t('library.missingFolder', entry.name, entry.path), 'error');
    void api.invoke('library:refresh', [id]);
    return;
  }
  // Opened twice meanwhile (a double click).
  if (useWorkspace.getState().projects.some((p) => p.id === id)) return activateProject(id);
  const sameFolder = useWorkspace
    .getState()
    .projects.find((p) => pathIdentity(p.path) === pathIdentity(entry.path));
  if (sameFolder) return activateProject(sameFolder.id);
  const remembered = entry.remembered;
  const project: Project = {
    id: entry.id,
    name: entry.name,
    path: entry.path,
    color: entry.color,
    terminals: remembered?.terminals ?? [],
    layout: remembered?.layout ?? { columns: [], active: 0 },
  };
  useWorkspace.setState((w) => {
    const projects = [...w.projects];
    const at = atIndex === undefined ? projects.length : Math.max(0, Math.min(projects.length, atIndex));
    projects.splice(at, 0, project);
    return { projects, activeProjectId: project.id };
  });
  if (remembered) void op({ op: 'remember', id, remembered: null });
  void op({ op: 'opened', id, at: Date.now() });
  if (project.terminals.length > 0) activateProject(project.id);
  else newTerminal(project.id);
}

export async function pickAndAddProject(): Promise<void> {
  const path = await pickHostFolder(t('projects.addTitle'));
  if (path) await addProject(path);
}

/**
 * Closes a tab. The project stays in the library and remembers its terminals (reopening brings them back, screens
 * included) unless `forget`.
 */
export async function closeProject(
  id: string,
  o: { forget?: boolean; confirm?: boolean } = {},
): Promise<void> {
  const project = useWorkspace.getState().projects.find((p) => p.id === id);
  if (!project) return;
  const forget = o.forget === true;
  if (project.terminals.length > 0 && o.confirm !== false) {
    const ok = await confirmDialog({
      title: t(
        forget ? 'projects.forgetConfirm' : 'projects.closeConfirm',
        project.name,
        project.terminals.length,
      ),
      body: forget ? undefined : t('projects.closeBody'),
      ok: t(forget ? 'projects.closeForget' : 'projects.close'),
      danger: forget,
    });
    if (!ok) return;
  }
  const inLibrary = useLibrary.getState().entries.some((e) => e.id === id);
  if (!forget && inLibrary && project.terminals.length > 0) {
    // The setup (main saves it right away); the host saves the screens as the shells stop below.
    await op({ op: 'remember', id, remembered: { terminals: project.terminals, layout: project.layout } });
  } else if (inLibrary) {
    await op({ op: 'remember', id, remembered: null });
  }
  for (const term of project.terminals) disposeTerminal(term.id, forget || !inLibrary);
  useWorkspace.setState((ws) => {
    const index = ws.projects.findIndex((p) => p.id === id);
    const projects = ws.projects.filter((p) => p.id !== id);
    const activeProjectId =
      ws.activeProjectId === id
        ? (projects[Math.min(index, projects.length - 1)]?.id ?? null)
        : ws.activeProjectId;
    return { projects, activeProjectId };
  });
  const next = activeProject();
  if (next) activateProject(next.id);
  // The last tab closed: the library is the home screen.
  else openLibrary(true);
}

/** `sync`: the library entry follows (false when the library is the one asking). */
export function renameProject(id: string, name: string, sync = true): void {
  const clean = name.trim();
  if (!clean) return;
  updateProject(id, (p) => ({ ...p, name: clean }));
  if (sync && entryById(id)) void op({ op: 'rename', id, name: clean });
}

export function setProjectColor(id: string, color: string | null, sync = true): void {
  updateProject(id, (p) => ({ ...p, color }));
  if (sync && entryById(id)) void op({ op: 'color', id, color });
}

export function moveProject(id: string, toIndex: number): void {
  useWorkspace.setState((ws) => {
    const from = ws.projects.findIndex((p) => p.id === id);
    if (from < 0) return ws;
    const projects = [...ws.projects];
    const [moved] = projects.splice(from, 1);
    projects.splice(Math.max(0, Math.min(projects.length, toIndex)), 0, moved!);
    return { projects };
  });
}

export function cycleProject(delta: number): void {
  const ws = useWorkspace.getState();
  if (ws.projects.length < 2) return;
  const i = ws.projects.findIndex((p) => p.id === ws.activeProjectId);
  const next = ws.projects[(i + delta + ws.projects.length) % ws.projects.length]!;
  activateProject(next.id);
  openLibrary(false);
}

// ───────────── Terminals ─────────────

function uniqueName(project: Project, base: string): string {
  const names = new Set(project.terminals.map((t) => t.name));
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base} ${i}`)) return `${base} ${i}`;
}

export interface NewTerminalOptions {
  profileId?: string;
  split?: boolean;
  color?: string | null;
  cwd?: string | null;
  name?: string;
  /** What starts in the new shell (see shared/launchers); a plain shell by default. */
  launcher?: LauncherId;
  /** Resume this Claude session (implies a Claude launcher). */
  resume?: { sessionId: string; codeMode: boolean };
}

export function newTerminal(projectId: string, o: NewTerminalOptions = {}): string | null {
  const project = useWorkspace.getState().projects.find((p) => p.id === projectId);
  if (!project) return null;
  const app = useApp.getState();
  const profileId = o.profileId || app.defaultProfileId;
  const profile = app.profiles.find((p) => p.id === profileId);
  const kind = launcher(
    o.resume ? (o.resume.codeMode ? 'claude-code-mode' : 'claude') : (o.launcher ?? 'shell'),
  );
  const spec: TerminalSpec = {
    id: newId('t'),
    name: uniqueName(
      project,
      o.name ??
        (kind.name ? t(kind.name) : null) ??
        profile?.name ??
        t('terminals.defaultName', project.terminals.length + 1),
    ),
    color: o.color ?? null,
    profileId,
    lastCwd: o.cwd ?? null,
    ...(kind.claude
      ? {
          claude: {
            sessionId: o.resume && isSessionId(o.resume.sessionId) ? o.resume.sessionId : null,
            codeMode: kind.claude.codeMode,
            active: true,
          },
        }
      : {}),
  };
  updateProject(projectId, (p) => {
    const layout =
      o.split && p.layout.columns.length < MAX_COLUMNS
        ? splitRight(p.layout, spec.id)
        : showTerminal(p.layout, spec.id);
    return { ...p, terminals: [...p.terminals, spec], layout };
  });
  if (useWorkspace.getState().activeProjectId !== projectId)
    useWorkspace.setState({ activeProjectId: projectId });
  // A new terminal is meant to be seen.
  openLibrary(false);
  startTerminal(spec.id);
  focusTerminal(spec.id);
  return spec.id;
}

export function newTerminalInActive(o: Parameters<typeof newTerminal>[1] = {}): void {
  const p = activeProject();
  if (p) newTerminal(p.id, o);
}

export function duplicateTerminal(id: string): void {
  const found = findTerminal(id);
  if (!found) return;
  const { project, terminal } = found;
  newTerminal(project.id, {
    profileId: terminal.profileId,
    color: terminal.color,
    cwd: terminal.lastCwd,
    name: terminal.name,
    split: true,
  });
}

export async function closeTerminal(id: string): Promise<void> {
  const found = findTerminal(id);
  if (!found) return;
  if (useApp.getState().settings.confirmCloseRunning) {
    const busy = await api.invoke('pty:busy', [id]);
    if (busy.length > 0) {
      const ok = await confirmDialog({
        title: t('terminals.closeRunning', found.terminal.name),
        ok: t('terminals.close'),
        danger: true,
      });
      if (!ok) return;
    }
  }
  disposeTerminal(id, true);
  updateProject(found.project.id, (p) => {
    const terminals = p.terminals.filter((x) => x.id !== id);
    return { ...p, terminals, layout: removeTerminalFromLayout(p.layout, id, terminals) };
  });
  const focused = focusedTerminalId();
  if (focused) focusTerminal(focused);
}

export function updateTerminal(id: string, patch: Partial<Omit<TerminalSpec, 'id'>>): void {
  const found = findTerminal(id);
  if (!found) return;
  updateProject(found.project.id, (p) => ({
    ...p,
    terminals: p.terminals.map((x) => (x.id === id ? { ...x, ...patch } : x)),
  }));
}

/** The user's rename: the name is locked against Claude's atelier_set_title. */
export function renameTerminal(id: string, name: string): void {
  const clean = name.trim();
  if (clean) updateTerminal(id, { name: clean, nameLocked: true });
}

/** The shell's prompt came back: the Claude session of this terminal ended (it is no longer resumed on start). */
export function endClaudeSession(id: string): void {
  const term = findTerminal(id)?.terminal;
  if (term?.claude?.active) updateTerminal(id, { claude: { ...term.claude, active: false } });
}

/**
 * The terminal running a Claude session, if one of the workspace does: the same session must never be resumed in
 * two terminals (both would write one transcript).
 */
export function terminalWithSession(sessionId: string): TerminalSpec | null {
  for (const p of useWorkspace.getState().projects) {
    const term = p.terminals.find((x) => x.claude?.active && x.claude.sessionId === sessionId);
    if (term) return term;
  }
  return null;
}

export function moveTerminal(id: string, toIndex: number): void {
  const found = findTerminal(id);
  if (!found) return;
  updateProject(found.project.id, (p) => {
    const terminals = [...p.terminals];
    const from = terminals.findIndex((x) => x.id === id);
    const [moved] = terminals.splice(from, 1);
    terminals.splice(Math.max(0, Math.min(terminals.length, toIndex)), 0, moved!);
    return { ...p, terminals };
  });
}

/** Shows a terminal (focusing its column if visible, else in the focused column). */
export function selectTerminal(id: string): void {
  const found = findTerminal(id);
  if (!found) return;
  if (useWorkspace.getState().activeProjectId !== found.project.id) activateProject(found.project.id);
  openLibrary(false);
  setLayout(found.project.id, (l) => showTerminal(l, id));
  focusTerminal(id);
}

export function cycleTerminal(delta: number): void {
  const p = activeProject();
  if (!p || p.terminals.length === 0) return;
  const current = focusedTerminalId();
  const i = p.terminals.findIndex((x) => x.id === current);
  selectTerminal(p.terminals[(i + delta + p.terminals.length) % p.terminals.length]!.id);
}

export function dropOnColumn(terminalId: string, column: number, side: DropSide): void {
  const p = activeProject();
  if (!p || !p.terminals.some((x) => x.id === terminalId)) return;
  if (
    side !== 'center' &&
    p.layout.columns.length >= MAX_COLUMNS &&
    !p.layout.columns.some((c) => c.terminalId === terminalId)
  ) {
    toast(t('pane.full'));
    return;
  }
  setLayout(p.id, (l) => dropTerminalOp(l, terminalId, column, side));
  focusTerminal(terminalId);
}

export function splitActive(): void {
  const p = activeProject();
  if (!p) return;
  if (p.layout.columns.length >= MAX_COLUMNS) {
    toast(t('pane.full'));
    return;
  }
  // Prefer a terminal that isn't visible; otherwise open a new one.
  const visible = new Set(p.layout.columns.map((c) => c.terminalId));
  const hidden = p.terminals.find((x) => !visible.has(x.id));
  if (hidden) {
    setLayout(p.id, (l) => splitRight(l, hidden.id));
    focusTerminal(hidden.id);
  } else {
    newTerminal(p.id, { split: true });
  }
}

export function closeColumn(index: number): void {
  const p = activeProject();
  if (!p) return;
  setLayout(p.id, (l) => closeColumnOp(l, index));
  const focused = focusedTerminalId();
  if (focused) focusTerminal(focused);
}

export function focusColumn(index: number): void {
  const p = activeProject();
  const col = p?.layout.columns[index];
  if (!p || !col) return;
  if (p.layout.active !== index) setLayout(p.id, (l) => ({ ...l, active: index }));
  focusTerminal(col.terminalId);
}

export function cycleColumn(delta: number): void {
  const p = activeProject();
  if (!p || p.layout.columns.length < 2) return;
  focusColumn((p.layout.active + delta + p.layout.columns.length) % p.layout.columns.length);
}

export function resizeColumns(index: number, delta: number): void {
  const p = activeProject();
  if (p) setLayout(p.id, (l) => resizeColumnsOp(l, index, delta));
}

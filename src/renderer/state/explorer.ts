import { create } from 'zustand';
import type { StringKey } from '@shared/i18n';
import type { ConflictChoice, FsEntry, FsListing, FsRoot, Transfer, TransferPlan } from '@shared/files';
import { hostBasename } from '@shared/files';
import { api } from '../lib/api';
import { confirmDialog, promptDialog, saveSettings, t, toast, useApp } from './app';
import { activeProject, findTerminal, focusedTerminalId } from './workspace';

/** A conflict the window asks about (one at a time, with "the same for the rest"). */
export interface ConflictAsk {
  plan: TransferPlan;
  /** Index into plan.items. */
  index: number;
  /** Conflicts after this one. */
  remaining: number;
  resolve: (r: { choice: ConflictChoice; all: boolean } | null) => void;
}

interface ExplorerState {
  /** The folder at the top of the tree. */
  root: string | null;
  /** Where the root came from: it follows the active project only while it is the project's. */
  rootKind: 'project' | 'other';
  /** The project the root was taken from (a switch of project moves it). */
  projectId: string | null;
  expanded: Record<string, true>;
  listings: Record<string, FsListing>;
  loading: Record<string, true>;
  selected: string[];
  /** The row the keyboard is on. */
  focus: string | null;
  /** Where Shift+click and Shift+arrows range from. */
  anchor: string | null;
  /** The folder a drop from this computer would go into. */
  dropTarget: string | null;
  transfers: Transfer[];
  conflict: ConflictAsk | null;
  /** Files of a remote host already fetched for dragging out (path|size|mtime). */
  dragReady: Record<string, true>;
}

export const useExplorer = create<ExplorerState>(() => ({
  root: null,
  rootKind: 'project',
  projectId: null,
  expanded: {},
  listings: {},
  loading: {},
  selected: [],
  focus: null,
  anchor: null,
  dropTarget: null,
  transfers: [],
  conflict: null,
  dragReady: {},
}));

const isRemote = () => useApp.getState().host.remote;

// ───────────── Panel ─────────────

export function toggleExplorer(open?: boolean): void {
  const next = open ?? !useApp.getState().settings.explorerOpen;
  void saveSettings({ explorerOpen: next });
  if (next) followProject(true);
}

/** Expanded folders and root per project, kept while the window lives (switching projects comes back to them). */
const memory = new Map<
  string,
  { root: string; rootKind: 'project' | 'other'; expanded: Record<string, true> }
>();

/** The root follows the active project (unless the user took it elsewhere in this project). */
export function followProject(force = false): void {
  const p = activeProject();
  const st = useExplorer.getState();
  if (!force && p?.id === st.projectId) return;
  if (st.projectId && st.root)
    memory.set(st.projectId, { root: st.root, rootKind: st.rootKind, expanded: st.expanded });
  if (!p) {
    useExplorer.setState({
      projectId: null,
      root: null,
      rootKind: 'project',
      expanded: {},
      selected: [],
      focus: null,
      anchor: null,
    });
    return;
  }
  if (p.id === st.projectId && st.root) return void refresh();
  const saved = memory.get(p.id);
  useExplorer.setState({
    projectId: p.id,
    root: saved?.root ?? p.path,
    rootKind: saved?.rootKind ?? 'project',
    expanded: saved?.expanded ?? {},
    selected: [],
    focus: null,
  });
  void refresh();
}

export function setRoot(path: string, kind: 'project' | 'other' = 'other'): void {
  useExplorer.setState({ root: path, rootKind: kind, expanded: {}, selected: [], focus: null });
  void loadDir(path);
}

export function rootToProject(): void {
  const p = activeProject();
  if (p) setRoot(p.path, 'project');
}

/** The focused terminal's folder (what its shell last reported), else the project's. */
export function terminalFolder(): string | null {
  const id = focusedTerminalId();
  const found = id ? findTerminal(id) : null;
  return found?.terminal.lastCwd ?? found?.project.path ?? null;
}

export function rootToTerminal(): void {
  const dir = terminalFolder();
  if (dir) setRoot(dir, dir === activeProject()?.path ? 'project' : 'other');
}

export const hostRoots = (): Promise<FsRoot[]> => api.invoke('fs:roots');

// ───────────── Listings ─────────────

const generation = new Map<string, number>();

/** Lists a folder (files, size and date); only the newest answer for a folder is kept. */
export async function loadDir(path: string): Promise<void> {
  const gen = (generation.get(path) ?? 0) + 1;
  generation.set(path, gen);
  useExplorer.setState((s) => ({ loading: { ...s.loading, [path]: true } }));
  let l: FsListing;
  try {
    l = await api.invoke('fs:list', path, {
      files: true,
      details: true,
      hidden: useApp.getState().settings.explorerHidden,
    });
  } catch {
    // Reconnecting: the folder stays as it was.
    l = useExplorer.getState().listings[path] ?? {
      path,
      parent: null,
      entries: [],
      truncated: false,
      error: 'denied',
    };
  }
  if (generation.get(path) !== gen) return;
  useExplorer.setState((s) => {
    const loading = { ...s.loading };
    delete loading[path];
    // Keyed by the folder asked for (the host may answer with a normalized path).
    return { listings: { ...s.listings, [path]: l }, loading };
  });
}

/** The root and every open folder again (after a change, when the window comes back, on "Refresh"). */
export async function refresh(): Promise<void> {
  const { root, expanded } = useExplorer.getState();
  if (!root) return;
  await Promise.all([root, ...Object.keys(expanded)].map((d) => loadDir(d)));
}

export function toggleFolder(path: string, open?: boolean): void {
  const { expanded, listings } = useExplorer.getState();
  const next = open ?? !expanded[path];
  const e = { ...expanded };
  if (next) e[path] = true;
  else delete e[path];
  useExplorer.setState({ expanded: e });
  if (next && !listings[path]) void loadDir(path);
}

export function setHidden(on: boolean): void {
  void saveSettings({ explorerHidden: on }).then(() => refresh());
}

// ───────────── Selection ─────────────

/** Click: one; Ctrl: add or remove; Shift: the range from the focus over the rows on screen (in order). */
export function select(path: string, mode: 'one' | 'toggle' | 'range', order: string[] = []): void {
  const { selected, anchor } = useExplorer.getState();
  if (mode === 'toggle') {
    const has = selected.includes(path);
    useExplorer.setState({
      selected: has ? selected.filter((p) => p !== path) : [...selected, path],
      focus: path,
      anchor: path,
    });
  } else if (mode === 'range' && anchor && order.includes(anchor) && order.includes(path)) {
    const i = order.indexOf(anchor);
    const j = order.indexOf(path);
    useExplorer.setState({ selected: order.slice(Math.min(i, j), Math.max(i, j) + 1), focus: path });
  } else useExplorer.setState({ selected: [path], focus: path, anchor: path });
  prefetchSelected();
}

/** The entry of a path, from the listings on screen. */
export function entryOf(path: string): FsEntry | null {
  for (const l of Object.values(useExplorer.getState().listings)) {
    const e = l.entries.find((x) => x.path === path);
    if (e) return e;
  }
  return null;
}

/** As main's DRAG_MAX_BYTES: files up to this size are fetched ahead to be dragged out. */
const DRAG_PREFETCH_MAX = 8 * 1024 * 1024;

const dragKey = (e: FsEntry) => `${e.path}|${e.size ?? 0}|${Math.floor(e.mtimeMs ?? 0)}`;

/** One small file of a remote host selected: fetched ahead so that it can be dragged out of the window. */
function prefetchSelected(): void {
  const { selected } = useExplorer.getState();
  if (!isRemote() || selected.length !== 1) return;
  const e = entryOf(selected[0]!);
  if (!e || e.dir || e.size === undefined || e.size > DRAG_PREFETCH_MAX) return;
  if (useExplorer.getState().dragReady[dragKey(e)]) return;
  void api
    .invoke('files:prefetch', { path: e.path, size: e.size, mtimeMs: e.mtimeMs ?? 0 })
    .then((ok) => {
      if (ok) useExplorer.setState((s) => ({ dragReady: { ...s.dragReady, [dragKey(e)]: true } }));
    })
    .catch(() => undefined);
}

// ───────────── Dragging out ─────────────

/** What is being dragged out of the explorer (a terminal it lands on pastes the host's path, not a copy's). */
let dragging: { path: string; name: string; at: number } | null = null;

/**
 * A row starts being dragged. Returns true when the system's drag takes over (a file of this computer, or a remote
 * one fetched ahead): the caller cancels the page's own drag. Otherwise the page's drag carries the host path (to a
 * terminal), and dropping it outside the window downloads it.
 */
export function startDragOut(e: FsEntry): boolean {
  dragging = { path: e.path, name: e.name, at: Date.now() };
  const native = !isRemote() || (!e.dir && !!useExplorer.getState().dragReady[dragKey(e)]);
  if (native)
    void api
      .invoke('files:drag-out', { path: e.path, size: e.size ?? 0, mtimeMs: e.mtimeMs ?? 0 })
      .catch(() => false);
  return native;
}

/** The page's drag of a row ended outside the window (nothing took it): it is downloaded instead. */
export function dragEndedOutside(e: FsEntry): void {
  dragging = null;
  if (!isRemote()) return;
  toast(
    t(e.dir || (e.size ?? 0) > DRAG_PREFETCH_MAX ? 'explorer.dragTooBig' : 'explorer.dragFetching', e.name),
  );
  void download([e.path]);
}

export function endDrag(): void {
  dragging = null;
}

/**
 * A terminal got a drop: the host path when it came from the explorer (the system's drag brings a copy of this
 * computer, or the item itself), null otherwise.
 */
export function takeExplorerDrop(dt: DataTransfer | null): string | null {
  const own = dt?.getData(HOST_PATH_MIME);
  if (own) {
    dragging = null;
    return own;
  }
  const d = dragging;
  dragging = null;
  if (!d || Date.now() - d.at > 60_000) return null;
  // The system's drag: what was dropped must be the file that was dragged (by name).
  const files = [...(dt?.files ?? [])];
  return files.length === 1 && files[0]!.name === d.name ? d.path : null;
}

/** The page's own drag of explorer rows carries the host path under this type. */
export const HOST_PATH_MIME = 'application/x-atelier-host-path';

// ───────────── Conflicts ─────────────

/** Asks about each conflict of a plan; null when the user cancelled. */
async function askConflicts(plan: TransferPlan): Promise<Record<number, ConflictChoice> | null> {
  const out: Record<number, ConflictChoice> = {};
  for (let n = 0; n < plan.conflicts.length; n++) {
    const index = plan.conflicts[n]!;
    const r = await new Promise<{ choice: ConflictChoice; all: boolean } | null>((resolve) =>
      useExplorer.setState({
        conflict: { plan, index, remaining: plan.conflicts.length - n - 1, resolve },
      }),
    );
    useExplorer.setState({ conflict: null });
    if (!r) return null;
    if (r.all) {
      for (const i of plan.conflicts.slice(n)) out[i] = r.choice;
      break;
    }
    out[index] = r.choice;
  }
  return out;
}

export function answerConflict(r: { choice: ConflictChoice; all: boolean } | null): void {
  useExplorer.getState().conflict?.resolve(r);
}

/** What a plan says before it runs: why it can't, names changed, links left out, long paths. */
function planNotes(plan: TransferPlan): boolean {
  if (plan.error) {
    toast(errorText(plan.error), 'error');
    return false;
  }
  if (plan.renamed.length > 0) {
    const r = plan.renamed[0]!;
    toast(t('explorer.renamedNames', plan.renamed.length, r.from, r.to));
  }
  if (plan.skipped.length > 0) toast(t('explorer.skippedLinks', plan.skipped.length));
  if (plan.longPaths) toast(t('explorer.longPath'));
  return true;
}

async function runPlan(plan: TransferPlan): Promise<void> {
  if (!planNotes(plan)) return;
  if (plan.items.length === 0) return;
  const choices = await askConflicts(plan);
  if (!choices) return;
  const tr = await api.invoke('files:start', plan.planId, choices);
  if (tr) upsertTransfer(tr);
}

// ───────────── Transfers ─────────────

/** The project's name names the folder in Downloads (the host's when there is no project). */
function downloadFolderName(): string {
  return activeProject()?.name || useApp.getState().host.name || 'Atelier';
}

export async function download(paths: string[]): Promise<void> {
  if (!isRemote() || paths.length === 0) return;
  try {
    await runPlan(await api.invoke('files:plan-download', { paths, folderName: downloadFolderName() }));
  } catch (err) {
    toast(errorText(String((err as Error)?.message ?? err)), 'error');
  }
}

/** Files and folders of this computer into a folder of the host (a copy when the host is this computer). */
export async function upload(sources: string[], destDir: string): Promise<void> {
  const list = sources.filter(Boolean);
  if (list.length === 0 || !destDir) return;
  try {
    await runPlan(await api.invoke('files:plan-upload', { sources: list, destDir }));
  } catch (err) {
    toast(errorText(String((err as Error)?.message ?? err)), 'error');
  }
}

export async function pickAndUpload(kind: 'files' | 'folder', destDir: string): Promise<void> {
  const picked = await api.invoke('files:pick-upload', kind);
  if (picked?.length) await upload(picked, destDir);
}

export const cancelTransfer = (id: string) => void api.invoke('files:cancel', id);
export const showLocal = (path: string) => void api.invoke('files:show', path);

export async function clearTransfers(): Promise<void> {
  useExplorer.setState({ transfers: await api.invoke('files:clear') });
}

function upsertTransfer(tr: Transfer): void {
  useExplorer.setState((s) => {
    const i = s.transfers.findIndex((x) => x.id === tr.id);
    const list = [...s.transfers];
    if (i >= 0) list[i] = tr;
    else list.push(tr);
    return { transfers: list };
  });
}

/** Transfer events: progress, then a word when one ends (and the folder it filled is listed again). */
export function initExplorer(): () => void {
  const off = api.on('files:transfer', (tr) => {
    const before = useExplorer.getState().transfers.find((x) => x.id === tr.id);
    upsertTransfer(tr);
    if (before?.state === tr.state || (tr.state !== 'done' && tr.state !== 'failed')) return;
    const label = transferLabel(tr);
    if (tr.state === 'failed') toast(t('explorer.tFailed', label, errorText(tr.error ?? '')), 'error');
    else if (tr.failures.length > 0) toast(t('explorer.tPartial', label, tr.failures.length), 'error');
    else toast(t(tr.kind === 'download' ? 'explorer.downloaded' : 'explorer.uploaded', tr.dest), 'success');
    if (tr.kind === 'upload') {
      const { listings } = useExplorer.getState();
      if (listings[tr.dest]) void loadDir(tr.dest);
      else void refresh();
    }
  });
  void api
    .invoke('files:transfers')
    .then((list) => useExplorer.setState({ transfers: list }))
    .catch(() => undefined);
  const onFocus = () => {
    if (useApp.getState().settings.explorerOpen) void refresh();
  };
  window.addEventListener('focus', onFocus);
  return () => {
    off();
    window.removeEventListener('focus', onFocus);
  };
}

export function transferLabel(tr: Transfer): string {
  return /^\d+$/.test(tr.label) && tr.files !== 1 ? t('explorer.items', tr.label) : tr.label;
}

// ───────────── Changes on the host ─────────────

/** The folder a new item, an upload or a drop goes into: the selected folder, or a selected file's folder. */
export function targetFolder(): string | null {
  const { selected, root } = useExplorer.getState();
  if (selected.length === 1) {
    const e = entryOf(selected[0]!);
    if (e?.dir) return e.path;
    if (e) return parentOf(e.path) ?? root;
  }
  return root;
}

/** The folder a listed entry is in (from the listings: the host's own answer, whatever its OS). */
export function parentOf(path: string): string | null {
  for (const [dir, l] of Object.entries(useExplorer.getState().listings))
    if (l.entries.some((e) => e.path === path)) return dir;
  return null;
}

export async function newFolder(parent: string): Promise<void> {
  const name = await promptDialog({ title: t('files.newFolderName'), value: '', ok: t('files.newFolder') });
  if (!name) return;
  const r = await api.invoke('fs:mkdir', parent, name);
  if (!r.ok) return toast(errorText(r.error), 'error');
  toggleFolder(parent, true);
  await loadDir(parent);
  useExplorer.setState({ selected: [r.path], focus: r.path });
}

export async function renameEntry(path: string): Promise<void> {
  const platform = useApp.getState().host.platform;
  const old = hostBasename(platform, path);
  const name = await promptDialog({ title: t('explorer.renameTitle'), value: old, ok: t('explorer.rename') });
  if (!name || name === old) return;
  const r = await api.invoke('fs:rename', path, name);
  if (!r.ok) return toast(t('explorer.notRenamed', old, errorText(r.error)), 'error');
  const parent = parentOf(path);
  // An open folder renamed: what was open under it is listed under its new name.
  const { expanded } = useExplorer.getState();
  if (expanded[path]) toggleFolder(r.path, true);
  if (parent) await loadDir(parent);
  useExplorer.setState({ selected: [r.path], focus: r.path });
}

export async function deleteEntries(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const host = useApp.getState().host;
  const ok = await confirmDialog({
    title:
      paths.length === 1
        ? t('explorer.deleteOne', hostBasename(host.platform, paths[0]!))
        : t('explorer.deleteMany', paths.length),
    body: t('explorer.deleteBody', host.name),
    ok: t('explorer.delete'),
    danger: true,
  });
  if (!ok) return;
  const parents = new Set(paths.map(parentOf).filter((p): p is string => !!p));
  const results = await api.invoke('fs:delete', paths);
  for (const r of results.filter((x) => !x.ok))
    toast(
      t('explorer.notDeleted', hostBasename(host.platform, r.path), errorText(r.error ?? 'denied')),
      'error',
    );
  if (results.some((r) => r.ok)) toast(t('explorer.deleted'), 'success');
  useExplorer.setState((s) => ({ selected: s.selected.filter((p) => !paths.includes(p)) }));
  await Promise.all([...parents].map((p) => loadDir(p)));
}

/** A file of the host on this computer's screen: opened with its app here; fetched first from another computer. */
export function openEntry(e: FsEntry): void {
  if (e.dir) return toggleFolder(e.path);
  if (isRemote()) void download([e.path]);
  else void api.invoke('shell:open-path', e.path);
}

// ───────────── Words ─────────────

const ERR_KEYS: Record<string, StringKey> = {
  exists: 'explorer.err.exists',
  invalid: 'explorer.err.invalid',
  denied: 'explorer.err.denied',
  busy: 'explorer.err.busy',
  missing: 'explorer.err.missing',
  protected: 'explorer.err.protected',
  space: 'explorer.err.space',
  changed: 'explorer.err.changed',
  disconnected: 'explorer.err.disconnected',
  reconnecting: 'explorer.err.disconnected',
  timeout: 'explorer.err.disconnected',
  'too-many': 'explorer.err.too-many',
  'host-changed': 'explorer.hostChanged',
};

export function errorText(code: string): string {
  const k = ERR_KEYS[code];
  return k ? t(k) : t('explorer.err.other', code);
}

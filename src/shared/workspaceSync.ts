import type { PaneColumn, Project, TerminalSpec, Workspace } from './workspace';
import { isSessionId } from './workspace';

/**
 * Workspace changes as small operations. A view keeps the last workspace the host confirmed (its base), sends what
 * changed since (`diffWorkspace`), and puts its unconfirmed changes back on top of whatever the host sends next
 * (`applyWorkspaceOps`). Operations name fields, so two views (or a view and the host) touching different things
 * of one terminal both keep their change. What a view looks at (its active tab, its focused column) is its own and
 * never travels.
 */

type ProjectFields = Pick<Project, 'name' | 'path' | 'color'>;
type TerminalFields = Omit<TerminalSpec, 'id'>;
/** A null field value removes an optional field (JSON has no undefined). */
type Patch<T> = { [K in keyof T]?: T[K] | null };

export type WorkspaceOp =
  | { op: 'project:add'; project: Project; index: number }
  | { op: 'project:remove'; id: string }
  | { op: 'project:patch'; id: string; fields: Patch<ProjectFields> }
  | { op: 'project:order'; ids: string[] }
  | { op: 'layout'; projectId: string; columns: PaneColumn[] }
  | { op: 'terminal:add'; projectId: string; terminal: TerminalSpec; index: number }
  | { op: 'terminal:remove'; projectId: string; id: string }
  | { op: 'terminal:patch'; id: string; fields: Patch<TerminalFields> }
  | { op: 'terminal:order'; projectId: string; ids: string[] }
  /** The project a view shows: remembered as the one to show first next time. */
  | { op: 'active'; projectId: string | null };

const PROJECT_FIELDS = ['name', 'path', 'color'] as const;
const TERMINAL_FIELDS = ['name', 'color', 'profileId', 'lastCwd', 'nameLocked', 'claude', 'browser'] as const;
/** Optional fields: null (or absent) removes them. */
const OPTIONAL = new Set<string>(['nameLocked', 'claude', 'browser']);

/** Deep equality of JSON values, whatever the key order. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((x, i) => same(x, bb[i]));
  }
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return (
    ka.length === kb.length &&
    ka.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

function fieldsPatch<T extends object>(base: T, next: T, keys: readonly (keyof T)[]): Patch<T> | null {
  const out: Patch<T> = {};
  let any = false;
  for (const k of keys) {
    const was = base[k];
    const now = next[k];
    if (same(was, now)) continue;
    out[k] = (now === undefined ? null : now) as T[typeof k] | null;
    any = true;
  }
  return any ? out : null;
}

function orderChanged(base: string[], next: string[]): boolean {
  const common = new Set(next.filter((id) => base.includes(id)));
  const a = base.filter((id) => common.has(id));
  const b = next.filter((id) => common.has(id));
  return !same(a, b);
}

/** What changed from `base` to `next`, as operations (view state left out). */
export function diffWorkspace(base: Workspace, next: Workspace): WorkspaceOp[] {
  const ops: WorkspaceOp[] = [];
  const before = new Map(base.projects.map((p) => [p.id, p]));
  const after = new Map(next.projects.map((p) => [p.id, p]));
  for (const p of base.projects) if (!after.has(p.id)) ops.push({ op: 'project:remove', id: p.id });
  next.projects.forEach((p, index) => {
    const old = before.get(p.id);
    if (!old) {
      ops.push({ op: 'project:add', project: p, index });
      return;
    }
    const fields = fieldsPatch<ProjectFields>(old, p, PROJECT_FIELDS);
    if (fields) ops.push({ op: 'project:patch', id: p.id, fields });
    const termsBefore = new Map(old.terminals.map((t) => [t.id, t]));
    const termsAfter = new Set(p.terminals.map((t) => t.id));
    for (const t of old.terminals)
      if (!termsAfter.has(t.id)) ops.push({ op: 'terminal:remove', projectId: p.id, id: t.id });
    p.terminals.forEach((t, i) => {
      const was = termsBefore.get(t.id);
      if (!was) {
        ops.push({ op: 'terminal:add', projectId: p.id, terminal: t, index: i });
        return;
      }
      const tf = fieldsPatch<TerminalFields>(was, t, TERMINAL_FIELDS);
      if (tf) ops.push({ op: 'terminal:patch', id: t.id, fields: tf });
    });
    const ids = p.terminals.map((t) => t.id);
    if (
      orderChanged(
        old.terminals.map((t) => t.id),
        ids,
      )
    )
      ops.push({ op: 'terminal:order', projectId: p.id, ids });
    if (!same(old.layout.columns, p.layout.columns))
      ops.push({ op: 'layout', projectId: p.id, columns: p.layout.columns });
  });
  if (
    orderChanged(
      base.projects.map((p) => p.id),
      next.projects.map((p) => p.id),
    )
  )
    ops.push({ op: 'project:order', ids: next.projects.map((p) => p.id) });
  return ops;
}

function patchObject<T extends object>(obj: T, fields: object, keys: readonly string[]): T {
  const out = { ...obj } as Record<string, unknown>;
  const f = fields as Record<string, unknown>;
  for (const k of keys) {
    if (!(k in f)) continue;
    const v = f[k];
    if (v === null && OPTIONAL.has(k)) delete out[k];
    else if (v !== undefined) out[k] = v;
  }
  return out as T;
}

function reorder<T extends { id: string }>(items: T[], ids: string[]): T[] {
  const byId = new Map(items.map((x) => [x.id, x]));
  const ordered = ids.map((id) => byId.get(id)).filter((x): x is T => !!x);
  const rest = items.filter((x) => !ids.includes(x.id));
  return [...ordered, ...rest];
}

const clampIndex = (i: number, len: number) =>
  Math.max(0, Math.min(len, Number.isFinite(i) ? Math.floor(i) : len));

/**
 * Applies operations; ones that no longer fit (a project or terminal that is gone, one that already exists) are
 * skipped, so applying the same operations twice changes nothing.
 */
export function applyWorkspaceOps(ws: Workspace, ops: readonly WorkspaceOp[]): Workspace {
  let projects = ws.projects;
  let activeProjectId = ws.activeProjectId;
  const mapProject = (id: string, fn: (p: Project) => Project) => {
    projects = projects.map((p) => (p.id === id ? fn(p) : p));
  };
  for (const o of ops) {
    if (!o || typeof o !== 'object') continue;
    switch (o.op) {
      case 'project:add':
        if (o.project && typeof o.project.id === 'string' && !projects.some((p) => p.id === o.project.id)) {
          projects = [...projects];
          projects.splice(clampIndex(o.index, projects.length), 0, o.project);
        }
        break;
      case 'project:remove':
        projects = projects.filter((p) => p.id !== o.id);
        break;
      case 'project:patch':
        mapProject(o.id, (p) => patchObject(p, o.fields ?? {}, PROJECT_FIELDS));
        break;
      case 'project:order':
        if (Array.isArray(o.ids)) projects = reorder(projects, o.ids);
        break;
      case 'layout':
        if (Array.isArray(o.columns))
          mapProject(o.projectId, (p) => ({
            ...p,
            layout: {
              columns: o.columns,
              active: Math.min(p.layout.active, Math.max(0, o.columns.length - 1)),
            },
          }));
        break;
      case 'terminal:add':
        if (o.terminal && typeof o.terminal.id === 'string')
          mapProject(o.projectId, (p) => {
            if (p.terminals.some((t) => t.id === o.terminal.id)) return p;
            const terminals = [...p.terminals];
            terminals.splice(clampIndex(o.index, terminals.length), 0, o.terminal);
            return { ...p, terminals };
          });
        break;
      case 'terminal:remove':
        mapProject(o.projectId, (p) => ({ ...p, terminals: p.terminals.filter((t) => t.id !== o.id) }));
        break;
      case 'terminal:patch':
        projects = projects.map((p) =>
          p.terminals.some((t) => t.id === o.id)
            ? {
                ...p,
                terminals: p.terminals.map((t) =>
                  t.id === o.id ? patchObject(t, o.fields ?? {}, TERMINAL_FIELDS) : t,
                ),
              }
            : p,
        );
        break;
      case 'terminal:order':
        if (Array.isArray(o.ids))
          mapProject(o.projectId, (p) => ({ ...p, terminals: reorder(p.terminals, o.ids) }));
        break;
      case 'active':
        if (o.projectId === null || projects.some((p) => p.id === o.projectId)) activeProjectId = o.projectId;
        break;
    }
  }
  if (activeProjectId && !projects.some((p) => p.id === activeProjectId))
    activeProjectId = projects[0]?.id ?? null;
  return projects === ws.projects && activeProjectId === ws.activeProjectId
    ? ws
    : { ...ws, projects, activeProjectId };
}

/**
 * The host's workspace as this view shows it: its own active project and focused columns stay (when they still
 * exist), everything else is the host's.
 */
export function withViewState(host: Workspace, view: Workspace): Workspace {
  const viewActive = new Map(view.projects.map((p) => [p.id, p.layout.active]));
  const projects = host.projects.map((p) => {
    const active = viewActive.get(p.id);
    if (active === undefined || active === p.layout.active) return p;
    const clamped = Math.min(active, Math.max(0, p.layout.columns.length - 1));
    return clamped === p.layout.active ? p : { ...p, layout: { ...p.layout, active: clamped } };
  });
  const keep = view.activeProjectId && projects.some((p) => p.id === view.activeProjectId);
  const activeProjectId = keep ? view.activeProjectId : (host.activeProjectId ?? projects[0]?.id ?? null);
  return { ...host, projects, activeProjectId };
}

// ───────────── What the host learns about a terminal ─────────────

function findTerm(ws: Workspace, id: string): TerminalSpec | null {
  for (const p of ws.projects) {
    const t = p.terminals.find((x) => x.id === id);
    if (t) return t;
  }
  return null;
}

/** The shell reported its working directory (OSC 7). */
export function opsForCwd(ws: Workspace, id: string, cwd: string): WorkspaceOp[] {
  const t = findTerm(ws, id);
  return t && t.lastCwd !== cwd ? [{ op: 'terminal:patch', id, fields: { lastCwd: cwd } }] : [];
}

/** A Claude session started in this terminal (hook SessionStart): it is resumed when the terminal starts again. */
export function opsForClaudeSession(
  ws: Workspace,
  id: string,
  s: { sessionId: string; codeMode: boolean },
): WorkspaceOp[] {
  const t = findTerm(ws, id);
  if (!t || !isSessionId(s.sessionId)) return [];
  const c = t.claude;
  if (c?.active && c.sessionId === s.sessionId && c.codeMode === s.codeMode) return [];
  return [
    {
      op: 'terminal:patch',
      id,
      fields: { claude: { sessionId: s.sessionId, codeMode: s.codeMode, active: true } },
    },
  ];
}

/** The shell's prompt came back: the Claude session of this terminal ended (it is no longer resumed on start). */
export function opsForClaudeEnded(ws: Workspace, id: string): WorkspaceOp[] {
  const t = findTerm(ws, id);
  return t?.claude?.active
    ? [{ op: 'terminal:patch', id, fields: { claude: { ...t.claude, active: false } } }]
    : [];
}

/** A title from the terminal's Claude session; a name the user gave by hand wins. */
export function opsForClaudeTitle(ws: Workspace, id: string, title: string): WorkspaceOp[] {
  const t = findTerm(ws, id);
  const clean = title.trim();
  if (!t || t.nameLocked || !clean || t.name === clean) return [];
  return [{ op: 'terminal:patch', id, fields: { name: clean } }];
}

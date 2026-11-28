import { describe, expect, it } from 'vitest';
import type { Project, TerminalSpec, Workspace } from '@shared/workspace';
import {
  applyWorkspaceOps,
  diffWorkspace,
  opsForClaudeEnded,
  opsForClaudeSession,
  opsForClaudeTitle,
  opsForCwd,
  same,
  withViewState,
} from '@shared/workspaceSync';

const term = (id: string, over: Partial<TerminalSpec> = {}): TerminalSpec => ({
  id,
  name: id,
  color: null,
  profileId: 'pwsh',
  lastCwd: null,
  ...over,
});
const project = (id: string, terms: TerminalSpec[]): Project => ({
  id,
  name: id,
  path: 'C:\\' + id,
  color: null,
  terminals: terms,
  layout: { columns: terms.slice(0, 1).map((t) => ({ terminalId: t.id, weight: 1 })), active: 0 },
});
const ws = (...projects: Project[]): Workspace => ({
  version: 1,
  projects,
  activeProjectId: projects[0]?.id ?? null,
});
const shared = (w: Workspace) => ({
  ...w,
  activeProjectId: null,
  projects: w.projects.map((p) => ({ ...p, layout: { ...p.layout, active: 0 } })),
});

describe('workspace sync', () => {
  const base = ws(project('p1', [term('a'), term('b')]), project('p2', [term('c')]));

  it('rebuilds the edited workspace from its diff', () => {
    const next: Workspace = {
      ...base,
      projects: [
        {
          ...base.projects[1]!,
          name: 'renamed',
          terminals: [term('c', { claude: { sessionId: null, codeMode: false, active: true } }), term('d')],
        },
        {
          ...base.projects[0]!,
          terminals: [term('b', { name: 'build' }), term('a')],
          layout: {
            columns: [
              { terminalId: 'b', weight: 0.5 },
              { terminalId: 'a', weight: 0.5 },
            ],
            active: 1,
          },
        },
        project('p3', [term('e')]),
      ],
    };
    const ops = diffWorkspace(base, next);
    expect(same(shared(applyWorkspaceOps(base, ops)), shared(next))).toBe(true);
    // Applying again changes nothing.
    const once = applyWorkspaceOps(base, ops);
    expect(same(applyWorkspaceOps(once, ops), once)).toBe(true);
    expect(diffWorkspace(base, base)).toEqual([]);
  });

  it('keeps both changes when a view and the host edit different fields of one terminal', () => {
    const view: Workspace = {
      ...base,
      projects: [
        { ...base.projects[0]!, terminals: [term('a', { name: 'api', nameLocked: true }), term('b')] },
        base.projects[1]!,
      ],
    };
    const host = applyWorkspaceOps(base, opsForCwd(base, 'a', 'C:\\work'));
    const rebased = applyWorkspaceOps(host, diffWorkspace(base, view));
    const a = rebased.projects[0]!.terminals[0]!;
    expect(a).toMatchObject({ name: 'api', nameLocked: true, lastCwd: 'C:\\work' });
  });

  it('drops changes to a terminal another view closed', () => {
    const view = applyWorkspaceOps(base, [{ op: 'terminal:patch', id: 'b', fields: { name: 'x' } }]);
    const host = applyWorkspaceOps(base, [{ op: 'terminal:remove', projectId: 'p1', id: 'b' }]);
    const rebased = applyWorkspaceOps(host, diffWorkspace(base, view));
    expect(rebased.projects[0]!.terminals.map((t) => t.id)).toEqual(['a']);
  });

  it('removes an optional field with null', () => {
    const withClaude = applyWorkspaceOps(
      base,
      opsForClaudeSession(base, 'a', { sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e', codeMode: false }),
    );
    expect(withClaude.projects[0]!.terminals[0]!.claude?.active).toBe(true);
    const ops = diffWorkspace(withClaude, base);
    expect(ops).toEqual([{ op: 'terminal:patch', id: 'a', fields: { claude: null } }]);
    expect('claude' in applyWorkspaceOps(withClaude, ops).projects[0]!.terminals[0]!).toBe(false);
  });

  it("never sends what a view looks at, and keeps it when the host's workspace arrives", () => {
    const view: Workspace = {
      ...base,
      activeProjectId: 'p2',
      projects: [
        { ...base.projects[0]!, layout: { ...base.projects[0]!.layout, active: 0 } },
        base.projects[1]!,
      ],
    };
    expect(diffWorkspace(base, view)).toEqual([]);
    const host: Workspace = { ...base, activeProjectId: 'p1' };
    expect(withViewState(host, view).activeProjectId).toBe('p2');
    // A project the view showed is gone: it falls back to the host's.
    expect(withViewState(ws(project('p1', [term('a')])), view).activeProjectId).toBe('p1');
  });

  it('turns what the host learns into operations, only when something changes', () => {
    expect(opsForCwd(base, 'a', 'C:\\x')).toHaveLength(1);
    expect(opsForCwd(base, 'zz', 'C:\\x')).toEqual([]);
    expect(opsForClaudeEnded(base, 'a')).toEqual([]);
    expect(opsForClaudeSession(base, 'a', { sessionId: 'not-a-uuid', codeMode: false })).toEqual([]);
    const locked = applyWorkspaceOps(base, [{ op: 'terminal:patch', id: 'a', fields: { nameLocked: true } }]);
    expect(opsForClaudeTitle(locked, 'a', 'Login form')).toEqual([]);
    expect(opsForClaudeTitle(base, 'a', '  Login form ')).toEqual([
      { op: 'terminal:patch', id: 'a', fields: { name: 'Login form' } },
    ]);
  });

  it('skips malformed operations', () => {
    const bad = [
      null,
      { op: 'nope' },
      { op: 'project:add' },
      { op: 'terminal:add', projectId: 'p1' },
    ] as never[];
    expect(applyWorkspaceOps(base, bad)).toBe(base);
  });
});

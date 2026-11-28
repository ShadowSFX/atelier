import type { HostEmit } from '@shared/ipc';
import { parseWorkspace, type Workspace } from '@shared/workspace';
import { applyWorkspaceOps, same, type WorkspaceOp } from '@shared/workspaceSync';
import type { JsonStore } from '../store/JsonStore';

export interface WorkspaceHooks {
  /** A change from a view that still has paths a move just changed: they follow the move. */
  rebase?(ws: Workspace): Workspace;
  /** After every change (the library keeps its entries in step). */
  changed?(ws: Workspace): void;
}

/**
 * The workspace, owned by the host: views send operations (`apply`), the host's own findings (a terminal's working
 * directory, Claude sessions) go through `learn`, and every change reaches every view as 'workspace:changed' with
 * a new revision.
 */
export class WorkspaceService {
  private rev = 0;
  private frozen = false;
  private hooks: WorkspaceHooks = {};

  constructor(
    private readonly store: JsonStore<Workspace>,
    private readonly emit: HostEmit,
  ) {}

  setHooks(hooks: WorkspaceHooks): void {
    this.hooks = hooks;
  }

  get(): Workspace {
    return this.store.get();
  }

  load(): { ws: Workspace; rev: number } {
    return { ws: this.get(), rev: this.rev };
  }

  /** A view's changes. Ignored while quitting (shells dying then must not change the saved workspace). */
  apply(ops: WorkspaceOp[]): { rev: number } {
    if (this.frozen || !Array.isArray(ops) || ops.length === 0) return { rev: this.rev };
    const cur = this.get();
    let next = parseWorkspace(applyWorkspaceOps(cur, ops.slice(0, 500)));
    next = this.hooks.rebase?.(next) ?? next;
    return this.commit(cur, next);
  }

  /** What the host found out, as operations computed from the current workspace. */
  learn(ops: (ws: Workspace) => WorkspaceOp[]): void {
    if (this.frozen) return;
    const list = ops(this.get());
    if (list.length) this.apply(list);
  }

  /** A whole new workspace (a move rewrote its paths). */
  set(ws: Workspace): void {
    this.commit(this.get(), parseWorkspace(ws));
  }

  private commit(cur: Workspace, next: Workspace): { rev: number } {
    if (same(cur, next)) return { rev: this.rev };
    this.store.set(next);
    this.rev++;
    this.hooks.changed?.(next);
    this.emit('workspace:changed', next, this.rev);
    return { rev: this.rev };
  }

  freeze(): void {
    this.frozen = true;
  }

  flushPending(): void {
    this.store.flushPending();
  }
}

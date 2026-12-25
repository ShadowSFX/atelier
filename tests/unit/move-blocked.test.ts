import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type * as FsPromises from 'node:fs/promises';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { MoveProgress } from '@shared/move';
import type { Workspace } from '@shared/workspace';

/**
 * A folder Windows won't rename (a program keeps files in it open): the move waits for the user instead of failing,
 * keeps a finished copy, names the programs, and goes on with "Retry" or undoes everything with "Cancel".
 */

/** Renames refused as if the folder were in use (EBUSY), or as if it crossed drives (EXDEV). */
const refuse = { busy: new Set<string>(), crossDrive: new Set<string>() };

vi.mock('../../src/host/log', () => ({ log: { warn() {}, error() {}, info() {} } }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  const rename = async (from: string, to: string) => {
    // To the other "drive" a rename can't go; putting the original aside (same folder) can, unless it's busy.
    if (refuse.crossDrive.has(from) && !basename(to).startsWith('.atelier-'))
      throw Object.assign(new Error('EXDEV: cross-device'), { code: 'EXDEV' });
    if (refuse.busy.has(from)) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    return real.rename(from, to);
  };
  return { ...real, default: { ...real, rename }, rename };
});

const { LibraryService } = await import('../../src/host/library/LibraryService');
const { Mover } = await import('../../src/host/library/move');

const base = mkdtempSync(join(tmpdir(), 'atelier-move-blocked-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string) => {
  const d = join(base, name + '-' + ++n);
  mkdirSync(d, { recursive: true });
  return d;
};

function harness() {
  const root = fresh('move');
  const userData = fresh('data');
  const config = fresh('cfg');
  const source = join(root, 'apex');
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'package.json'), '{"name":"apex"}');
  writeFileSync(join(source, 'src', 'main.ts'), 'export {};');
  let ws: Workspace = {
    version: 1,
    activeProjectId: 'p1',
    projects: [
      {
        id: 'p1',
        name: 'apex',
        path: source,
        color: null,
        terminals: [{ id: 't1', name: 'dev', color: null, profileId: '', lastCwd: source }],
        layout: { columns: [{ terminalId: 't1', weight: 1 }], active: 0 },
      },
    ],
  };
  const events: string[] = [];
  const progress: MoveProgress[] = [];
  const library = new LibraryService({
    file: join(userData, 'library.json'),
    workspace: () => ws,
    emit: () => undefined,
    claudeExe: () => null,
    runner: () => async () => '',
    lang: () => 'en',
  });
  const mover: InstanceType<typeof Mover> = new Mover({
    library,
    workspace: { get: () => ws, set: (w) => (ws = w) },
    journalFile: join(userData, 'move-journal.json'),
    claudeConfigDir: config,
    claudeJson: join(config, '.claude.json'),
    protectedPaths: () => [userData],
    running: (id) => id === 't1',
    busy: () => [],
    foreground: () => new Map(),
    claudeState: () => null,
    kill: (id) => events.push('kill ' + id),
    settled: async () => undefined,
    stopBackground: async () => undefined,
    git: () => null,
    progress: (p) => progress.push(p),
    suspend: (id) => queueMicrotask(() => mover.ack(id, 'suspended')),
    committed: (id) => {
      events.push('committed');
      queueMicrotask(() => mover.ack(id, 'applied'));
    },
    aborted: (_id, ids) => events.push('aborted ' + ids.join(',')),
    holders: async () => [
      { pid: 10, name: 'Visual Studio Code' },
      { pid: 11, name: 'Visual Studio Code' },
    ],
    renameDelaysMs: [5, 5],
  });
  const until = (test: (p: MoveProgress) => boolean) =>
    new Promise<MoveProgress>((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const timer = setInterval(() => {
        const hit = progress.find(test);
        if (hit || Date.now() > deadline) {
          clearInterval(timer);
          if (hit) resolve(hit);
          else reject(new Error('timed out; phases: ' + progress.map((p) => p.phase).join(' ')));
        }
      }, 10);
    });
  const over = () => until((p) => ['done', 'failed', 'cancelled'].includes(p.phase));
  return { root, source, library, mover, events, progress, until, over, ws: () => ws };
}

describe('a move whose folder is in use', () => {
  it('waits on a rename, names the programs once, and moves on Retry', async () => {
    const h = harness();
    const dest = join(h.root, 'Projects', 'apex');
    refuse.busy.add(h.source);
    const plan = await h.mover.plan('p1', dest);
    expect(h.mover.start(plan.id, false)).toBe(true);

    const blocked = await h.until((p) => p.phase === 'blocked' && !!p.holders);
    expect(blocked.error).toBe('in-use');
    expect(blocked.holders).toEqual(['Visual Studio Code']);
    expect(h.mover.progress()?.phase).toBe('blocked');
    expect(existsSync(h.source)).toBe(true);
    expect(h.events).toEqual(['kill t1']); // the terminals stay stopped while it waits

    refuse.busy.delete(h.source);
    h.mover.retry('not-this-move'); // ignored
    h.mover.retry(plan.id);
    expect((await h.over()).phase).toBe('done');
    expect(existsSync(join(dest, 'package.json'))).toBe(true);
    expect(existsSync(h.source)).toBe(false);
    expect(h.library.entry('p1')!.path).toBe(dest);
    expect(h.mover.progress()).toBeNull();
  });

  it('keeps a finished copy while the original is in use, then puts the original aside on Retry', async () => {
    const h = harness();
    const dest = join(h.root, 'other-drive', 'apex');
    refuse.crossDrive.add(h.source);
    refuse.busy.add(h.source);
    const plan = await h.mover.plan('p1', dest);
    h.mover.start(plan.id, false);

    await h.until((p) => p.phase === 'blocked');
    expect(h.progress.map((p) => p.phase)).toContain('copying');
    // The copy is there and stays (it used to be deleted at this point).
    expect(readFileSync(join(dest, 'src', 'main.ts'), 'utf8')).toBe('export {};');
    expect(existsSync(h.source)).toBe(true);

    refuse.busy.delete(h.source);
    h.mover.retry(plan.id);
    expect((await h.over()).phase).toBe('done');
    expect(existsSync(h.source)).toBe(false);
    expect(existsSync(join(dest, 'package.json'))).toBe(true);
    // Copied once: after the wait the original was measured and found unchanged.
    expect(h.progress.filter((p) => p.phase === 'copying' && p.bytes === 0)).toHaveLength(1);
  });

  it('copies again when the original changed while it was in use', async () => {
    const h = harness();
    const dest = join(h.root, 'other-drive', 'apex');
    refuse.crossDrive.add(h.source);
    refuse.busy.add(h.source);
    const plan = await h.mover.plan('p1', dest);
    h.mover.start(plan.id, false);

    await h.until((p) => p.phase === 'blocked');
    writeFileSync(join(h.source, 'src', 'saved-meanwhile.ts'), 'export const late = 1;');
    refuse.busy.delete(h.source);
    h.mover.retry(plan.id);
    expect((await h.over()).phase).toBe('done');
    expect(readFileSync(join(dest, 'src', 'saved-meanwhile.ts'), 'utf8')).toBe('export const late = 1;');
    expect(h.progress.filter((p) => p.phase === 'copying' && p.bytes === 0)).toHaveLength(2);
  });

  it('Cancel while it waits removes the copy and starts the terminals where they were', async () => {
    const h = harness();
    const dest = join(h.root, 'other-drive', 'apex');
    refuse.crossDrive.add(h.source);
    refuse.busy.add(h.source);
    const plan = await h.mover.plan('p1', dest);
    h.mover.start(plan.id, false);

    await h.until((p) => p.phase === 'blocked');
    h.mover.cancel(plan.id);
    expect((await h.over()).phase).toBe('cancelled');
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(join(h.source, 'package.json'))).toBe(true);
    expect(h.events).toEqual(['kill t1', 'aborted t1']);
    expect(h.library.entry('p1')!.path).toBe(h.source);
    refuse.busy.delete(h.source);
  });
});

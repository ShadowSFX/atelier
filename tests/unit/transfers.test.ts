import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Transfer } from '@shared/files';
import type { HostInvoke } from '@shared/ipc';

vi.mock('../../src/host/log', () => ({ log: { warn() {}, error() {}, info() {} } }));
const { FsService } = await import('../../src/host/fs/FsService');
const { TransferManager } = await import('../../src/main/transfers/TransferManager');

const base = mkdtempSync(join(tmpdir(), 'atelier-tr-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** A host behind a "remote link": every answer goes through JSON (as over the WebSocket). */
function setup(opts: { platform?: string; hostPlatform?: string; delay?: number } = {}) {
  const root = mkdtempSync(join(base, 'case-'));
  const hostDir = join(root, 'host');
  const downloads = join(root, 'downloads');
  mkdirSync(hostDir);
  const fs = new FsService(join(root, 'uploads'));
  const handlers: Record<string, (...a: never[]) => unknown> = {
    'fs:walk': (p: string) => fs.walk(p),
    'fs:read': (p: string, o: number, l: number, e: never) => fs.read(p, o, l, e),
    'fs:exists': (d: string, n: string[]) => fs.exists(d, n),
    'fs:free': (d: string) => fs.free(d),
    'fs:mkdir': (p: string, n: string) => fs.mkdir(p, n),
    'upload:begin': (n: string, s: number, d: never) => fs.uploadBegin(n, s, d),
    'upload:chunk': (i: string, b: string, o: number) => fs.uploadChunk(i, b, o),
    'upload:end': (i: string) => fs.uploadEnd(i),
    'upload:abort': (i: string) => fs.uploadAbort(i),
  };
  const link = { broken: false, calls: 0 };
  const events: Transfer[] = [];
  const waiters: { id: string; resolve: (t: Transfer) => void }[] = [];
  const tm = new TransferManager({
    call: (async (channel: keyof HostInvoke, args: unknown[]) => {
      link.calls++;
      if (opts.delay) await new Promise((r) => setTimeout(r, opts.delay));
      if (link.broken) throw new Error('disconnected');
      const v = await (handlers[channel] as (...a: unknown[]) => unknown)(...args);
      return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
    }) as never,
    isLocal: () => false,
    hostPlatform: () => opts.hostPlatform ?? process.platform,
    downloadsDir: () => downloads,
    platform: opts.platform,
    emit: (t) => {
      events.push(t);
      if (['done', 'failed', 'cancelled'].includes(t.state))
        for (const w of waiters.filter((x) => x.id === t.id)) w.resolve(t);
    },
  });
  const finished = (id: string) => new Promise<Transfer>((resolve) => waiters.push({ id, resolve }));
  return { root, hostDir, downloads, tm, link, events, finished, handlers };
}

describe('TransferManager', () => {
  it('fetches a folder byte for byte (several chunks in flight), into Downloads/<project>', async () => {
    const { hostDir, downloads, tm, finished } = setup();
    const tree = join(hostDir, 'tree');
    mkdirSync(join(tree, 'sub', 'empty'), { recursive: true });
    const big = randomBytes(2.5 * 1024 * 1024);
    writeFileSync(join(tree, 'big.bin'), big);
    writeFileSync(join(tree, 'sub', 'crlf.txt'), 'a\r\nb\n');
    writeFileSync(join(tree, 'zero'), '');
    const plan = await tm.planDownload([tree], 'Mi: Proyecto');
    expect(plan.error).toBeUndefined();
    expect(plan.files).toBe(3);
    expect(plan.bytes).toBe(big.length + 5);
    const t = tm.start(plan.planId, {})!;
    const end = await finished(t.id);
    expect(end).toMatchObject({ state: 'done', filesDone: 3, failures: [] });
    const out = join(downloads, process.platform === 'win32' ? 'Mi_ Proyecto' : 'Mi: Proyecto', 'tree');
    expect(end.result).toBe(out);
    expect(readFileSync(join(out, 'big.bin')).equals(big)).toBe(true);
    // Line ends untouched.
    expect(readFileSync(join(out, 'sub', 'crlf.txt'), 'utf8')).toBe('a\r\nb\n');
    expect(readFileSync(join(out, 'zero')).length).toBe(0);
    expect(existsSync(join(out, 'sub', 'empty'))).toBe(true);
    expect(readdirSync(out).some((n) => n.includes('atelier-part'))).toBe(false);
  });

  it('asks about names already taken: skip, keep both, replace', async () => {
    const { hostDir, downloads, tm, finished } = setup();
    for (const n of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(hostDir, n), `new ${n}`);
    const dest = join(downloads, 'P');
    mkdirSync(dest, { recursive: true });
    for (const n of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(dest, n), 'old');
    const plan = await tm.planDownload(
      ['a.txt', 'b.txt', 'c.txt'].map((n) => join(hostDir, n)),
      'P',
    );
    expect(plan.conflicts).toEqual([0, 1, 2]);
    const t = tm.start(plan.planId, { 0: 'skip', 1: 'keep-both', 2: 'replace' })!;
    expect((await finished(t.id)).state).toBe('done');
    expect(readFileSync(join(dest, 'a.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(dest, 'b.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(dest, 'b (1).txt'), 'utf8')).toBe('new b.txt');
    expect(readFileSync(join(dest, 'c.txt'), 'utf8')).toBe('new c.txt');
    // A plan is used once.
    expect(tm.start(plan.planId, {})).toBeNull();
  });

  it('a conflict without an answer (or a bad one) is skipped, never overwritten', async () => {
    const { hostDir, downloads, tm, finished } = setup();
    writeFileSync(join(hostDir, 'x.txt'), 'new');
    mkdirSync(join(downloads, 'P'), { recursive: true });
    writeFileSync(join(downloads, 'P', 'x.txt'), 'old');
    const plan = await tm.planDownload([join(hostDir, 'x.txt')], 'P');
    const t = tm.start(plan.planId, { 0: 'whatever' as never })!;
    await finished(t.id);
    expect(readFileSync(join(downloads, 'P', 'x.txt'), 'utf8')).toBe('old');
  });

  it('sends a folder of this computer into a folder of the host, and merges on replace', async () => {
    const { root, hostDir, tm, finished } = setup();
    const local = join(root, 'local', 'pkg');
    mkdirSync(join(local, 'bin'), { recursive: true });
    const data = randomBytes(1.5 * 1024 * 1024);
    writeFileSync(join(local, 'data.bin'), data);
    writeFileSync(join(local, 'bin', 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
    const plan = await tm.planUpload([local], hostDir);
    expect(plan).toMatchObject({ files: 2, conflicts: [] });
    const t = tm.start(plan.planId, {})!;
    expect((await finished(t.id)).state).toBe('done');
    expect(readFileSync(join(hostDir, 'pkg', 'data.bin')).equals(data)).toBe(true);
    if (process.platform !== 'win32')
      expect((await import('node:fs')).statSync(join(hostDir, 'pkg', 'bin', 'run.sh')).mode & 0o111).not.toBe(
        0,
      );

    writeFileSync(join(local, 'data.bin'), 'changed');
    writeFileSync(join(hostDir, 'pkg', 'extra.txt'), 'stays');
    const again = await tm.planUpload([local], hostDir);
    expect(again.conflicts).toEqual([0]);
    const t2 = tm.start(again.planId, { 0: 'replace' })!;
    expect((await finished(t2.id)).state).toBe('done');
    expect(readFileSync(join(hostDir, 'pkg', 'data.bin'), 'utf8')).toBe('changed');
    expect(readFileSync(join(hostDir, 'pkg', 'extra.txt'), 'utf8')).toBe('stays');

    const both = await tm.planUpload([local], hostDir);
    const t3 = tm.start(both.planId, { 0: 'keep-both' })!;
    expect((await finished(t3.id)).result).toBe(join(hostDir, 'pkg (1)'));
  });

  it('names a Windows destination can not have are changed, and case-only twins kept apart', async () => {
    if (process.platform === 'win32') return; // these names can't exist on a Windows host to begin with
    const { hostDir, tm } = setup({ platform: 'win32' });
    const d = join(hostDir, 'mixed');
    mkdirSync(d);
    for (const n of ['a:b.txt', 'Readme', 'README', 'CON']) writeFileSync(join(d, n), n);
    const plan = await tm.planDownload([d], 'P');
    expect(plan.renamed).toEqual(
      expect.arrayContaining([
        { from: 'a:b.txt', to: 'a_b.txt' },
        { from: 'CON', to: 'CON_' },
      ]),
    );
    expect(plan.files).toBe(4);
    expect(plan.items).toEqual([{ name: 'mixed', dir: true }]);
  });

  it('cancelling stops it and leaves no half file', async () => {
    const { hostDir, downloads, tm, finished } = setup({ delay: 5 });
    writeFileSync(join(hostDir, 'huge.bin'), randomBytes(12 * 1024 * 1024));
    const plan = await tm.planDownload([join(hostDir, 'huge.bin')], 'P');
    const t = tm.start(plan.planId, {})!;
    setTimeout(() => tm.cancel(t.id), 15);
    expect((await finished(t.id)).state).toBe('cancelled');
    expect(readdirSync(join(downloads, 'P'))).toEqual([]);
  });

  it('a lost link fails the transfer (not file by file); the host drops the half file once idle', async () => {
    const { root, hostDir, link, tm, finished } = setup({ delay: 2 });
    const local = join(root, 'l');
    mkdirSync(local);
    for (let i = 0; i < 5; i++) writeFileSync(join(local, `f${i}.bin`), randomBytes(2 * 1024 * 1024));
    const plan = await tm.planUpload(
      readdirSync(local).map((n) => join(local, n)),
      hostDir,
    );
    const t = tm.start(plan.planId, {})!;
    setTimeout(() => (link.broken = true), 20);
    const end = await finished(t.id);
    expect(end).toMatchObject({ state: 'failed', error: 'disconnected' });
    expect(end.filesDone).toBeLessThan(5);
    // The abort couldn't reach the host: its idle timer (UPLOAD_IDLE_MS) removes the temporary (see files.test).
    expect(readdirSync(hostDir).filter((n) => !n.includes('atelier-part')).length).toBe(end.filesDone);
  });

  it('refuses when the host has no room', async () => {
    const { root, hostDir, tm, handlers } = setup();
    writeFileSync(join(root, 'f'), 'xyz');
    handlers['fs:free'] = () => 2;
    expect((await tm.planUpload([join(root, 'f')], hostDir)).error).toBe('space');
    handlers['fs:free'] = () => -1; // unknown: not refused
    expect((await tm.planUpload([join(root, 'f')], hostDir)).error).toBeUndefined();
  });
});

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  hostBasename,
  hostJoin,
  isInside,
  nameSet,
  pathCrumbs,
  safeLocalName,
  uniqueName,
  validFolderName,
} from '@shared/files';

vi.mock('../../src/host/log', () => ({ log: { warn() {}, error() {}, info() {} } }));
const { FsService } = await import('../../src/host/fs/FsService');

const base = mkdtempSync(join(tmpdir(), 'atelier-fs-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('folder names and paths', () => {
  it('accepts plain names and refuses separators, dots and Windows reserved names', () => {
    expect(validFolderName('mi-proyecto', 'win32')).toBe(true);
    expect(validFolderName('  spaced name ', 'linux')).toBe(true);
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'CON', 'lpt1.txt', 'name.', 'q?', 'x'.repeat(256)])
      expect(validFolderName(bad, 'win32')).toBe(false);
    expect(validFolderName('a\\b', 'linux')).toBe(true);
    expect(validFolderName('tab\there', 'linux')).toBe(false);
  });

  it('breaks a path into breadcrumbs', () => {
    expect(pathCrumbs('C:\\Users\\ana', 'win32')).toEqual([
      { name: 'C:', path: 'C:\\' },
      { name: 'Users', path: 'C:\\Users' },
      { name: 'ana', path: 'C:\\Users\\ana' },
    ]);
    expect(pathCrumbs('/home/ana', 'linux').map((c) => c.path)).toEqual(['/', '/home', '/home/ana']);
  });
});

describe('FsService', () => {
  const fs = new FsService(join(base, 'uploads'));
  const root = join(base, 'tree');
  mkdirSync(join(root, 'b-dir'), { recursive: true });
  mkdirSync(join(root, 'A-dir'));
  mkdirSync(join(root, '.hidden'));
  writeFileSync(join(root, 'file.txt'), 'x');

  it('lists folders first, sorted, without hidden ones or files unless asked', async () => {
    const l = await fs.list(root);
    expect(l.entries.map((e) => e.name)).toEqual(['A-dir', 'b-dir']);
    expect(l.parent).toBe(base);
    const all = await fs.list(root, { files: true, hidden: true });
    expect(all.entries.map((e) => e.name)).toEqual(['.hidden', 'A-dir', 'b-dir', 'file.txt']);
    expect((await fs.list(join(root, 'nope'))).error).toBe('missing');
  });

  it('makes a folder, and says why it could not', async () => {
    const r = await fs.mkdir(root, 'nuevo');
    expect(r).toEqual({ ok: true, path: join(root, 'nuevo') });
    expect(existsSync(join(root, 'nuevo'))).toBe(true);
    expect(await fs.mkdir(root, 'nuevo')).toEqual({ ok: false, error: 'exists' });
    expect(await fs.mkdir(root, '../escape')).toEqual({ ok: false, error: 'invalid' });
  });

  it('writes an upload in chunks, keeps its name, and refuses more than announced', async () => {
    const { id, path } = await fs.uploadBegin('captura de pantalla.png', 6);
    await fs.uploadChunk(id, Buffer.from('abc').toString('base64'));
    await fs.uploadChunk(id, Buffer.from('def').toString('base64'));
    expect(await fs.uploadEnd(id)).toBe(path);
    expect(path.endsWith('captura de pantalla.png')).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('abcdef');

    const big = await fs.uploadBegin('x.bin', 2);
    await expect(fs.uploadChunk(big.id, Buffer.from('toolong').toString('base64'))).rejects.toThrow();
    await expect(fs.uploadEnd(big.id)).rejects.toThrow('no such upload');

    const short = await fs.uploadBegin('y.bin', 10);
    await fs.uploadChunk(short.id, Buffer.from('a').toString('base64'));
    await expect(fs.uploadEnd(short.id)).rejects.toThrow('incomplete');
    expect(existsSync(short.path)).toBe(false);

    const weird = await fs.uploadBegin('..\\..\\evil:name?.txt', 1);
    expect(weird.path.startsWith(join(base, 'uploads'))).toBe(true);
    // Its own folder right under uploads: whatever the name had, it didn't climb out.
    expect(dirname(dirname(weird.path))).toBe(join(base, 'uploads'));
  });

  it('drops old uploads', async () => {
    const { id, path } = await fs.uploadBegin('old.txt', 1);
    await fs.uploadChunk(id, Buffer.from('o').toString('base64'));
    await fs.uploadEnd(id);
    const folder = join(path, '..');
    const old = new Date(Date.now() - 30 * 86_400_000);
    utimesSync(folder, old, old);
    fs.cleanup();
    expect(existsSync(folder)).toBe(false);
  });
});

describe('names across systems', () => {
  it('makes a name storable where it goes', () => {
    expect(safeLocalName('a:b?.txt', 'win32')).toBe('a_b_.txt');
    expect(safeLocalName('a:b?.txt', 'linux')).toBe('a:b?.txt');
    expect(safeLocalName('back\\slash', 'win32')).toBe('back_slash');
    expect(safeLocalName('trailing. ', 'win32')).toBe('trailing');
    expect(safeLocalName('CON', 'win32')).toBe('CON_');
    expect(safeLocalName('nul.txt', 'win32')).toBe('nul_.txt');
    expect(safeLocalName('..', 'linux')).toBe('_');
    expect(safeLocalName('x'.repeat(300) + '.txt', 'linux')).toMatch(/^x{196}\.txt$/);
  });

  it('finds a free "name (n)" (case-insensitively where the system is)', () => {
    const win = nameSet('win32', ['Readme.md', 'readme (1).md']);
    expect(uniqueName('README.md', win.has)).toBe('README (2).md');
    const lin = nameSet('linux', ['Readme.md']);
    expect(uniqueName('README.md', lin.has)).toBe('README.md');
    expect(uniqueName('a.b', (n) => n === 'a.b', true)).toBe('a.b (1)');
  });

  it('joins and splits host paths in the host style', () => {
    expect(hostJoin('win32', 'C:\\', 'x')).toBe('C:\\x');
    expect(hostJoin('win32', 'C:\\Users', 'x')).toBe('C:\\Users\\x');
    expect(hostJoin('linux', '/', 'x')).toBe('/x');
    expect(hostJoin('linux', '/home', 'x')).toBe('/home/x');
    expect(hostBasename('win32', 'C:\\Users\\ana\\')).toBe('ana');
    expect(hostBasename('linux', '/a/b c')).toBe('b c');
    expect(isInside('win32', 'c:\\users\\ANA\\p', 'C:\\Users\\ana')).toBe(true);
    expect(isInside('linux', '/home/ana2', '/home/ana')).toBe(false);
    expect(isInside('linux', '/home/ana', '/')).toBe(true);
  });

  it('breaks UNC and WSL paths into one root and folders', () => {
    expect(pathCrumbs('\\\\wsl.localhost\\Ubuntu\\home\\ana', 'win32')).toEqual([
      { name: 'Ubuntu', path: '\\\\wsl.localhost\\Ubuntu\\' },
      { name: 'home', path: '\\\\wsl.localhost\\Ubuntu\\home' },
      { name: 'ana', path: '\\\\wsl.localhost\\Ubuntu\\home\\ana' },
    ]);
  });
});

describe('FsService for the explorer', () => {
  const dir = join(base, 'explorer');
  const project = join(dir, 'proj');
  mkdirSync(join(project, 'src'), { recursive: true });
  const fs = new FsService(join(base, 'uploads2'), () => [project]);

  it('lists files with size and date, never the temporaries', async () => {
    writeFileSync(join(dir, 'a.txt'), 'hello');
    writeFileSync(join(dir, '.a.txt.atelier-part-0123abcd'), 'half');
    const l = await fs.list(dir, { files: true, hidden: true, details: true });
    const a = l.entries.find((e) => e.name === 'a.txt')!;
    expect(a.size).toBe(5);
    expect(a.mtimeMs).toBeGreaterThan(0);
    expect(a.link).toBe(false);
    expect(l.entries.some((e) => e.name.includes('atelier-part'))).toBe(false);
  });

  it('renames in place, and says why it could not', async () => {
    writeFileSync(join(dir, 'r1.txt'), '1');
    writeFileSync(join(dir, 'r2.txt'), '2');
    expect(await fs.rename(join(dir, 'r1.txt'), 'r3.txt')).toEqual({ ok: true, path: join(dir, 'r3.txt') });
    expect(await fs.rename(join(dir, 'r3.txt'), 'r2.txt')).toEqual({ ok: false, error: 'exists' });
    expect(await fs.rename(join(dir, 'r3.txt'), '../out.txt')).toEqual({ ok: false, error: 'invalid' });
    expect(await fs.rename(join(dir, 'gone.txt'), 'x.txt')).toEqual({ ok: false, error: 'missing' });
    expect(await fs.rename('relative.txt', 'x.txt')).toEqual({ ok: false, error: 'invalid' });
  });

  it('deletes, but never a root, home, or an open project (or what holds it)', async () => {
    mkdirSync(join(dir, 'del', 'inner'), { recursive: true });
    writeFileSync(join(dir, 'del', 'inner', 'f'), 'x');
    const r = await fs.remove([join(dir, 'del'), project, dir, '/', homedir(), join(dir, 'nope'), 'rel']);
    expect(r.map((x) => x.error ?? 'ok')).toEqual([
      'ok',
      'protected',
      'protected',
      'protected',
      'protected',
      'missing',
      'invalid',
    ]);
    expect(existsSync(join(dir, 'del'))).toBe(false);
    expect(existsSync(join(project, 'src'))).toBe(true);
    // Inside a project is fine.
    writeFileSync(join(project, 'src', 'tmp.txt'), 'x');
    expect((await fs.remove([join(project, 'src', 'tmp.txt')]))[0]!.ok).toBe(true);
  });

  it('tells which names are taken', () => {
    writeFileSync(join(dir, 'taken.txt'), '');
    expect(fs.exists(dir, ['taken.txt', 'free.txt', '../taken.txt'])).toEqual([true, false, false]);
  });

  it('walks a folder without following links', async () => {
    const w = join(dir, 'walk');
    mkdirSync(join(w, 'sub'), { recursive: true });
    writeFileSync(join(w, 'one.txt'), '1');
    writeFileSync(join(w, 'sub', 'two.txt'), '22');
    symlinkSync(w, join(w, 'sub', 'loop'));
    const r = await fs.walk(w);
    expect(r.dir).toBe(true);
    expect(r.entries.map((e) => `${e.rel}:${e.size}`).sort()).toEqual([
      'one.txt:1',
      'sub/two.txt:2',
      'sub:0',
    ]);
    expect(r.skipped).toEqual([{ rel: 'sub/loop', reason: 'link' }]);
    const one = await fs.walk(join(w, 'one.txt'));
    expect(one).toMatchObject({ dir: false, size: 1, name: 'one.txt' });
    expect((await fs.walk(join(w, 'none'))).error).toBe('missing');
  });

  it('reads a part of a file, and notices when it changed', async () => {
    const p = join(dir, 'read.bin');
    writeFileSync(p, 'abcdefgh');
    const s = statSync(p);
    const expect_ = { size: s.size, mtimeMs: s.mtimeMs };
    expect(Buffer.from(await fs.read(p, 2, 3, expect_), 'base64').toString()).toBe('cde');
    expect(Buffer.from(await fs.read(p, 6, 100), 'base64').toString()).toBe('gh');
    writeFileSync(p, 'abcdefghij');
    await expect(fs.read(p, 0, 3, expect_)).rejects.toThrow('changed');
    await expect(fs.read(join(dir, 'none'), 0, 1)).rejects.toThrow('missing');
  });

  it('uploads into a folder: chunks out of order, then new / replace / keep-both', async () => {
    const up = join(dir, 'up');
    mkdirSync(up);
    const a = await fs.uploadBegin('doc.txt', 6, { dir: up, mode: 'new', mtimeMs: 1_600_000_000_000 });
    await fs.uploadChunk(a.id, Buffer.from('def').toString('base64'), 3);
    await fs.uploadChunk(a.id, Buffer.from('abc').toString('base64'), 0);
    expect(await fs.uploadEnd(a.id)).toBe(join(up, 'doc.txt'));
    expect(readFileSync(join(up, 'doc.txt'), 'utf8')).toBe('abcdef');
    expect(Math.round(statSync(join(up, 'doc.txt')).mtimeMs / 1000)).toBe(1_600_000_000);

    await expect(fs.uploadBegin('doc.txt', 1, { dir: up, mode: 'new' })).rejects.toThrow('exists');

    const b = await fs.uploadBegin('doc.txt', 1, { dir: up, mode: 'keep-both' });
    await fs.uploadChunk(b.id, Buffer.from('b').toString('base64'), 0);
    expect(await fs.uploadEnd(b.id)).toBe(join(up, 'doc (1).txt'));

    const c = await fs.uploadBegin('doc.txt', 1, { dir: up, mode: 'replace' });
    await fs.uploadChunk(c.id, Buffer.from('c').toString('base64'), 0);
    await fs.uploadEnd(c.id);
    expect(readFileSync(join(up, 'doc.txt'), 'utf8')).toBe('c');
    expect(readdirSync(up).sort()).toEqual(['doc (1).txt', 'doc.txt']);
  });

  it('an aborted upload removes only its temporary, never the folder', async () => {
    const up = join(dir, 'keep');
    mkdirSync(up);
    writeFileSync(join(up, 'mine.txt'), 'mine');
    const a = await fs.uploadBegin('x.txt', 10, { dir: up, mode: 'new' });
    await fs.uploadChunk(a.id, Buffer.from('12').toString('base64'), 0);
    await fs.uploadAbort(a.id);
    expect(readdirSync(up)).toEqual(['mine.txt']);
    const b = await fs.uploadBegin('y.txt', 10, { dir: up, mode: 'new' });
    await expect(fs.uploadEnd(b.id)).rejects.toThrow('incomplete');
    expect(readdirSync(up)).toEqual(['mine.txt']);
    await expect(fs.uploadBegin('bad/name', 1, { dir: up, mode: 'new' })).rejects.toThrow('invalid');
    await expect(fs.uploadBegin('z', 1, { dir: join(up, 'none'), mode: 'new' })).rejects.toThrow('missing');
  });

  it('an upload whose sender went away is dropped after a minute, temporary included', async () => {
    const up = join(dir, 'idle');
    mkdirSync(up);
    vi.useFakeTimers();
    try {
      const a = await fs.uploadBegin('late.txt', 10, { dir: up, mode: 'new' });
      expect(readdirSync(up).length).toBe(1);
      await vi.advanceTimersByTimeAsync(61_000);
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 20));
      expect(readdirSync(up)).toEqual([]);
      await expect(fs.uploadEnd(a.id)).rejects.toThrow('no such upload');
    } finally {
      vi.useRealTimers();
    }
  });
});

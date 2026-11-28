import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { pathCrumbs, validFolderName } from '@shared/files';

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
    expect(weird.path).not.toContain('..');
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

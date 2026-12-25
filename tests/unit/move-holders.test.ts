import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { folderHolders } from '../../src/host/library/holders';

describe.runIf(process.platform === 'win32')('folder holders (Restart Manager)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('names the process that keeps a file of the folder open', async () => {
    const root = mkdtempSync(join(tmpdir(), 'atelier-holders-'));
    dirs.push(root);
    mkdirSync(join(root, 'deep', 'er'), { recursive: true });
    const file = join(root, 'deep', 'er', 'open.txt');
    writeFileSync(file, 'x');
    writeFileSync(join(root, 'closed.txt'), 'y');
    const fd = openSync(file, 'r');
    try {
      const holders = await folderHolders(root);
      expect(holders.map((h) => h.pid)).toContain(process.pid);
      expect(holders.find((h) => h.pid === process.pid)?.name).toBeTruthy();
    } finally {
      closeSync(fd);
    }
    expect((await folderHolders(root)).map((h) => h.pid)).not.toContain(process.pid);
  });

  it('finds nothing in an empty or missing folder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'atelier-holders-'));
    dirs.push(root);
    expect(await folderHolders(root)).toEqual([]);
    expect(await folderHolders(join(root, 'nope'))).toEqual([]);
  });
});

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { forgetHistory, historyDir, historyFile } from '../../src/host/shell/history';

const data = join('C:', 'data');

describe('historyFile', () => {
  it('gives each shell family its own file in the project folder', () => {
    const dir = join(data, 'history', 'p123');
    expect(historyFile(data, 'p123', 'powershell')).toBe(join(dir, 'powershell.txt'));
    expect(historyFile(data, 'p123', 'gitbash')).toBe(join(dir, 'bash_history'));
    expect(historyFile(data, 'p123', 'bash')).toBe(join(dir, 'bash_history'));
    expect(historyFile(data, 'p123', 'wsl')).toBe(join(dir, 'wsl_history'));
    expect(historyFile(data, 'p123', 'zsh')).toBe(join(dir, 'zsh_history'));
  });

  it('has none for shells without a history file Atelier can set', () => {
    expect(historyFile(data, 'p123', 'cmd')).toBeNull();
    expect(historyFile(data, 'p123', 'fish')).toBeNull();
    expect(historyFile(data, 'p123', 'other')).toBeNull();
  });
});

describe('historyDir', () => {
  it('uses a plain project id as is', () => {
    expect(historyDir(data, 'pAbC_1-2')).toBe(join(data, 'history', 'pAbC_1-2'));
  });

  it('never lets an id leave the history folder', () => {
    for (const id of ['../x', 'a/b', 'a\\b', '..', 'x'.repeat(65), 'C:\\evil', '']) {
      const dir = historyDir(data, id);
      expect(dirname(dir)).toBe(join(data, 'history'));
      expect(dir.slice(join(data, 'history').length + 1)).toMatch(/^h[0-9a-f]{32}$/);
    }
    expect(historyDir(data, '../x')).not.toBe(historyDir(data, 'a/b'));
  });
});

describe('forgetHistory', () => {
  let root = '';
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('removes the projects named and leaves the others', async () => {
    root = mkdtempSync(join(tmpdir(), 'atelier-history-'));
    for (const id of ['pa', 'pb']) {
      mkdirSync(historyDir(root, id), { recursive: true });
      writeFileSync(historyFile(root, id, 'powershell')!, 'echo hi\r\n');
    }
    await forgetHistory(root, ['pa', 'missing']);
    expect(existsSync(historyDir(root, 'pa'))).toBe(false);
    expect(existsSync(historyFile(root, 'pb', 'powershell')!)).toBe(true);
  });
});

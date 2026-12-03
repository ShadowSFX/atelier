import { describe, expect, it } from 'vitest';
import { CODE_MODE_ENV } from '@shared/launchers';
import type { Profile } from '@shared/shell';
import { buildLaunch, type ShellScripts } from '../../src/host/shell/integration';

const scripts: ShellScripts = {
  dir: 'C:\\data\\shell',
  bash: 'C:\\data\\shell\\atelier.bash',
  powershell: 'C:\\data\\shell\\atelier.ps1',
  zshDir: 'C:\\data\\shell\\zsh',
};
const wsl: Profile = {
  id: 'wsl:Ubuntu',
  name: 'Ubuntu',
  kind: 'wsl',
  file: 'C:\\Windows\\System32\\wsl.exe',
  args: [],
  distro: 'Ubuntu',
} as Profile;

describe('buildLaunch: launcher variables', () => {
  it('hands Code Mode to a WSL shell through WSLENV', () => {
    const l = buildLaunch({
      profile: wsl,
      cwd: 'C:\\work',
      scripts,
      powerline: false,
      env: { [CODE_MODE_ENV]: '1' },
      claudeExe: null,
      launchEnv: [CODE_MODE_ENV],
    });
    expect(l.env[CODE_MODE_ENV]).toBe('1');
    expect(l.env.WSLENV!.split(':')).toContain(CODE_MODE_ENV);
  });

  it('adds nothing to WSLENV without a launcher variable', () => {
    const l = buildLaunch({
      profile: wsl,
      cwd: 'C:\\work',
      scripts,
      powerline: false,
      env: {},
      claudeExe: null,
    });
    expect(l.env.WSLENV!.split(':')).not.toContain(CODE_MODE_ENV);
  });
});

describe('buildLaunch: project history', () => {
  const history = 'C:\\data\\history\\p1\\bash_history';
  const launch = (profile: Profile) =>
    buildLaunch({
      profile,
      cwd: 'C:\\work',
      scripts,
      powerline: false,
      env: { ATELIER_HISTORY: history },
      claudeExe: null,
    });

  it('hands WSL the path converted to Linux (WSLENV /p)', () => {
    expect(launch(wsl).env.WSLENV!.split(':')).toContain('ATELIER_HISTORY/p');
  });

  it('gives Git Bash forward slashes', () => {
    const l = launch({
      id: 'gitbash',
      name: 'Git Bash',
      kind: 'gitbash',
      file: 'bash.exe',
      args: [],
    } as Profile);
    expect(l.env.ATELIER_HISTORY).toBe('C:/data/history/p1/bash_history');
  });

  it('keeps it for PowerShell and drops it where no script reads it', () => {
    const ps = launch({
      id: 'pwsh',
      name: 'PowerShell',
      kind: 'powershell',
      file: 'pwsh.exe',
      args: [],
    } as Profile);
    expect(ps.env.ATELIER_HISTORY).toBe(history);
    const cmd = launch({ id: 'cmd', name: 'cmd', kind: 'cmd', file: 'cmd.exe', args: [] } as Profile);
    expect(cmd.env.ATELIER_HISTORY).toBeUndefined();
    const fish = launch({ id: 'fish', name: 'fish', kind: 'fish', file: 'fish', args: [] } as Profile);
    expect(fish.env.ATELIER_HISTORY).toBeUndefined();
  });
});

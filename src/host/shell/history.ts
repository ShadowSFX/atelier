import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ShellKind } from '@shared/shell';
import { log } from '../log';

/**
 * Each project keeps its own shell history: its terminals read and write `<userData>/history/<project>/<file>`
 * instead of the computer-wide one (PSReadLine's HistorySavePath, bash/zsh HISTFILE). The scripts in ./scripts copy
 * the global history into it the first time.
 */

/** Project ids come from the views (remote ones too): only a plain id becomes a folder name as is. */
function safeId(projectId: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) return projectId;
  return 'h' + createHash('sha256').update(projectId).digest('hex').slice(0, 32);
}

export function historyDir(userData: string, projectId: string): string {
  return join(userData, 'history', safeId(projectId));
}

/** One file per shell family (their formats differ); null where the shell keeps no history file (cmd). */
const FILES: Partial<Record<ShellKind, string>> = {
  powershell: 'powershell.txt',
  gitbash: 'bash_history',
  bash: 'bash_history',
  wsl: 'wsl_history',
  zsh: 'zsh_history',
};

export function historyFile(userData: string, projectId: string, kind: ShellKind): string | null {
  const name = FILES[kind];
  return name ? join(historyDir(userData, projectId), name) : null;
}

/** A project removed from the library takes its history with it. */
export async function forgetHistory(userData: string, projectIds: readonly string[]): Promise<void> {
  for (const id of projectIds) {
    try {
      await rm(historyDir(userData, id), { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      log.warn('history cleanup', id, err);
    }
  }
}

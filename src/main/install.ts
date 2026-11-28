import { spawn } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app, shell } from 'electron';
import { DATA_FOLDER } from '@shared/portable';
import { log } from './log';

/**
 * "Install on this computer": the portable Atelier.exe copies itself to the user's programs folder (no admin, no
 * setup), with its data next to it as everywhere (Atelier.data), a Start menu entry, and starts from there. It stays
 * the same portable exe, so it updates itself the same way. A 0.1.0 setup's folder is the same one: its copy already
 * turned itself into the portable exe there.
 */
export function installDir(): string {
  // Packaged checks install into a scratch folder (never the user's copy).
  if (process.env.ATELIER_INSTALL_DIR) return process.env.ATELIER_INSTALL_DIR;
  return join(
    process.env.LOCALAPPDATA || join(app.getPath('home'), 'AppData', 'Local'),
    'Programs',
    'Atelier',
  );
}

export function installState(): { state: 'available' | 'installed' | 'unsupported'; path: string } {
  const dir = installDir();
  const exe = process.env.PORTABLE_EXECUTABLE_FILE;
  const throwaway = !!process.env.ATELIER_USER_DATA && !process.env.ATELIER_INSTALL_DIR;
  if (process.platform !== 'win32' || !app.isPackaged || !exe || throwaway)
    return { state: 'unsupported', path: dir };
  return { state: dirname(exe).toLowerCase() === dir.toLowerCase() ? 'installed' : 'available', path: dir };
}

/** The Start menu entry, pointing at the installed exe. */
function startMenuShortcut(exe: string, appId: string): void {
  const link = join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Atelier.lnk');
  const ok = shell.writeShortcutLink(link, existsSync(link) ? 'replace' : 'create', {
    target: exe,
    cwd: dirname(exe),
    icon: exe,
    iconIndex: 0,
    appUserModelId: appId,
  });
  if (!ok) log.warn('start menu shortcut not written', link);
}

/**
 * Copies the portable exe (and, the first time, its data) to the programs folder. Call with the host stopped, so
 * every store and snapshot is on disk. Returns the installed exe.
 */
export function installCopy(dataDir: string, appId: string): string {
  const source = process.env.PORTABLE_EXECUTABLE_FILE;
  if (!source) throw new Error('not the portable exe');
  const dir = installDir();
  mkdirSync(dir, { recursive: true });
  const exe = join(dir, 'Atelier.exe');
  if (existsSync(exe)) {
    // A copy that is there already (an older install): replaced, the old one kept until this one is in place.
    const old = exe + '.old';
    rmSync(old, { force: true });
    renameSync(exe, old);
    try {
      copyFileSync(source, exe);
    } catch (err) {
      renameSync(old, exe);
      throw err;
    }
    rmSync(old, { force: true });
  } else copyFileSync(source, exe);
  const data = join(dir, DATA_FOLDER);
  if (!existsSync(data) && existsSync(dataDir)) {
    cpSync(dataDir, data, {
      recursive: true,
      // Logs and Chromium's caches belong to this copy.
      filter: (src) =>
        !/[\\/](logs|Crashpad|Cache|Code Cache|GPUCache|DawnCache|DawnGraphiteCache)([\\/]|$)/i.test(src),
    });
  }
  if (!process.env.ATELIER_INSTALL_DIR) startMenuShortcut(exe, appId);
  return exe;
}

/** Starts the installed copy; it waits for this one to let the host go (--handoff). */
export function launchInstalled(exe: string): void {
  const child = spawn(exe, ['--handoff'], { detached: true, stdio: 'ignore', cwd: dirname(exe) });
  child.unref();
}

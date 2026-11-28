// Must stay first: it sets the data folder (portable exe) before anything else asks Electron for paths.
import { dataInfo } from './dataDir';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserWindow } from 'electron';
import { app, dialog, MessageChannelMain, nativeTheme, shell } from 'electron';
import { QUIT_KILL_WAIT_MS } from '@shared/constants';
import { resolveLang } from '@shared/i18n';
import { parseSettings, type Settings } from '@shared/settings';
import { HostCore } from '../host/HostCore';
import { JsonStore } from '../host/store/JsonStore';
import { ClipboardService } from './clipboard';
import { HostRouter } from './HostRouter';
import { handle, send, setTrustedOrigin } from './ipc';
import { log } from './log';
import { Notifier, registerAppId } from './notifier';
import { repairShortcuts, setWindowAppDetails } from './shortcuts';
import { startUpdater } from './updater';
import { createMainWindow } from './window';

process.on('uncaughtException', (err) => log.error('uncaught', err));
process.on('unhandledRejection', (err) => log.error('unhandled rejection', err));

/** A directory passed on the command line (`atelier <dir>`), resolved against the caller's directory. */
function directoryArg(argv: string[], cwd: string): string | null {
  const args = argv.slice(app.isPackaged ? 1 : 2).filter((a) => !a.startsWith('-'));
  for (let i = args.length - 1; i >= 0; i--) {
    const p = resolve(cwd, args[i]!);
    try {
      if (existsSync(p) && statSync(p).isDirectory() && p !== resolve(app.getAppPath())) return p;
    } catch {
      /* not a path */
    }
  }
  return null;
}

// The data folder is set by ./dataDir (ATELIER_USER_DATA for end-to-end tests, or the portable folder).
for (const note of dataInfo.notes) log.info(`data: ${note}`);
if (dataInfo.fallback) log.warn(`data: the exe's folder isn't writable, using ${dataInfo.dir}`);
// Windows shows toasts only for a registered app id. The portable exe has no Start Menu shortcut to carry one and
// unpacks to a new folder each launch, so the id is fixed and registered for the user (registerAppId).
const APP_ID = app.isPackaged ? 'com.shadowsfx.atelier' : 'com.shadowsfx.atelier.dev';
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main();
}

async function main(): Promise<void> {
  let win: BrowserWindow | null = null;
  // Closing: the renderer asks about running programs and saves snapshots, then calls app:ready-to-quit.
  // From then on the workspace is frozen: shells dying while Atelier quits must not read as Claude sessions ending.
  let quitting = false;
  let pendingOpen = directoryArg(process.argv, process.cwd());

  app.on('second-instance', (_e, argv, cwd) => {
    const dir = directoryArg(argv, cwd);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
      if (dir) send(win, 'app:open-project', dir);
    }
  });

  await app.whenReady();
  const userData = app.getPath('userData');
  // End-to-end runs use a throwaway profile and leave the user's registry alone.
  if (process.platform === 'win32' && !process.env.ATELIER_USER_DATA) {
    void registerAppId(APP_ID, app.isPackaged ? 'Atelier' : 'Atelier (dev)', userData);
  }
  // The portable launcher (not the copy unpacked in %TEMP% that runs): the taskbar and shortcuts must point at it.
  const portableExe =
    process.platform === 'win32' && app.isPackaged && !process.env.ATELIER_USER_DATA
      ? (process.env.PORTABLE_EXECUTABLE_FILE ?? null)
      : null;
  if (portableExe) repairShortcuts(portableExe, APP_ID);

  // ───────────── Stores ─────────────
  const settings = new JsonStore<Settings>(join(userData, 'settings.json'), parseSettings);
  const clipboard = new ClipboardService(join(userData, 'pastes'));
  clipboard.cleanup();
  nativeTheme.themeSource = settings.get().theme;

  const notifier = new Notifier(
    () => win,
    () => !settings.get().notifySound,
  );

  // ───────────── Host (terminals, hub, library) ─────────────
  const host = await HostCore.start({
    userData,
    execPath: process.execPath,
    appPath: app.getAppPath(),
    settings: () => settings.get(),
    lang: () => resolveLang(settings.get().language, app.getLocale()),
    protectedPaths: () =>
      [
        dataInfo.dir,
        process.env.PORTABLE_EXECUTABLE_DIR ?? '',
        dirname(process.execPath),
        app.getAppPath(),
      ].filter(Boolean),
    appMemory: () => app.getAppMetrics().reduce((sum, m) => sum + m.memory.workingSetSize * 1024, 0),
    emit: (channel, ...args) => send(win, channel, ...args),
    hasView: () => !!win,
    onTerminalGone: (id) => notifier.closeFor(id),
  });
  // End-to-end tests (a throwaway profile) drive the host the way Claude Code's hooks do.
  if (process.env.ATELIER_USER_DATA) (globalThis as Record<string, unknown>).__atelierHost = host;
  const router = new HostRouter(host);
  router.register();
  const updater = startUpdater((s) => send(win, 'update:status', s));

  // ───────────── Window ─────────────
  const dark = nativeTheme.shouldUseDarkColors;
  win = createMainWindow(userData, dark);
  if (portableExe) setWindowAppDetails(win, portableExe, APP_ID);
  const devUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
  const pageUrl = devUrl ?? pathToFileURL(join(__dirname, '../renderer/index.html')).href;
  setTrustedOrigin((url) => url.startsWith(devUrl ?? pageUrl.replace(/index\.html$/, '')));

  win.webContents.on('did-finish-load', () => {
    send(win, 'update:status', updater.status());
    // A reload loses every xterm, not the shells: the renderer attaches to its terminals again.
    const { port1, port2 } = new MessageChannelMain();
    host.attachPort(port1);
    win?.webContents.postMessage('pty:port', null, [port2]);
    if (pendingOpen) {
      send(win, 'app:open-project', pendingOpen);
      pendingOpen = null;
    }
  });
  win.webContents.on('render-process-gone', (_e, d) => {
    log.error('renderer gone', d.reason);
    if (d.reason !== 'clean-exit') win?.webContents.reload();
  });
  const visibility = () => host.stats.setActive(!!win && win.isVisible() && !win.isMinimized());
  win.on('show', visibility);
  win.on('hide', visibility);
  win.on('minimize', visibility);
  win.on('restore', visibility);
  visibility();

  app.on('child-process-gone', (_e, d) => {
    if (d.type === 'GPU') {
      log.warn('GPU process gone', d.reason);
      setTimeout(() => send(win, 'gpu:restored'), 1500);
    }
  });

  let closeAcked = false;
  win.on('close', (e) => {
    if (quitting) return;
    // A crashed page can't answer: quit directly.
    if (!win || win.webContents.isCrashed()) return;
    e.preventDefault();
    closeAcked = false;
    send(win, 'app:closing');
    // A page that is still booting or hung never answers: don't keep the window open forever.
    setTimeout(() => !closeAcked && !quitting && finishQuit(false), 3000);
  });
  /** `restart`: the user chose "Restart" on a downloaded update. A plain quit installs it too, silently. */
  const finishQuit = (restart: boolean) => {
    if (quitting) return;
    quitting = true;
    settings.flushPending();
    const stopped = host.stop();
    notifier.closeAll();
    // Windows kills the shells one at a time (PtyManager.ptyQueue): the window goes now, the process once they are
    // gone (or after QUIT_KILL_WAIT_MS).
    win?.hide();
    void Promise.race([stopped, new Promise((r) => setTimeout(r, QUIT_KILL_WAIT_MS))]).then(() => {
      updater.apply(restart);
      win?.destroy();
      app.quit();
    });
  };
  app.on('window-all-closed', () => app.quit());

  // ───────────── IPC ─────────────
  handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    hostname: hostname(),
    home: homedir(),
    locale: app.getLocale(),
    dev: !app.isPackaged,
    dataDir: dataInfo.dir,
    dataFallback: dataInfo.fallback,
  }));
  handle('settings:load', () => settings.get());
  handle('settings:save', (patch) => {
    const next = parseSettings({ ...settings.get(), ...patch });
    settings.set(next);
    nativeTheme.themeSource = next.theme;
    return next;
  });
  handle('clipboard:read-paste', () => clipboard.read());
  handle('clipboard:write-text', (text) => clipboard.writeText(text));
  handle('dialog:pick-folder', async (title) => {
    const r = await dialog.showOpenDialog(win!, { title, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  handle('dialog:save-text', async ({ title, defaultName, text }) => {
    const r = await dialog.showSaveDialog(win!, { title, defaultPath: defaultName });
    if (r.canceled || !r.filePath) return false;
    writeFileSync(r.filePath, text, 'utf8');
    return true;
  });
  handle('shell:open-path', (path) => void shell.openPath(path));
  handle('shell:open-external', (url) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });
  handle('shell:beep', () => shell.beep());
  handle('window:set-chrome', ({ background, symbol }) => {
    if (process.platform !== 'darwin') win?.setTitleBarOverlay({ color: background, symbolColor: symbol });
    win?.setBackgroundColor(background);
  });
  handle('notify:show', (n) => notifier.show(n));
  handle('app:closing-ack', () => void (closeAcked = true));
  handle('app:ready-to-quit', (restart) => finishQuit(restart === true));
  handle('update:check', () => updater.check());

  if (devUrl) await win.loadURL(devUrl);
  else await win.loadFile(join(__dirname, '../renderer/index.html'));

  // Closed projects keep their terminals' snapshots (reopening them restores the screens); the library starts.
  host.startBackground();
}

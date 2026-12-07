// Must stay first: it sets the data folder (portable exe) before anything else asks Electron for paths.
import { dataInfo } from './dataDir';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserWindow } from 'electron';
import { app, dialog, MessageChannelMain, nativeImage, nativeTheme, shell } from 'electron';
import { QUIT_KILL_WAIT_MS } from '@shared/constants';
import { hostBasename } from '@shared/files';
import { HOST_EVENTS, type PtyFrame } from '@shared/ipc';
import { resolveLang } from '@shared/i18n';
import { parseSettings, type Settings } from '@shared/settings';
import { HostCore } from '../host/HostCore';
import { hostInfoFor, startRemote } from '../host/remote/compose';
import { JsonStore } from '../host/store/JsonStore';
import { applyLoginItem, BACKGROUND_ARG, BackgroundTray } from './background';
import { ClipboardService } from './clipboard';
import { acquireHostLock, forwardToHost, hostLockPath, type Forwarded } from '../host/hostLock';
import { installCopy, installState, launchInstalled } from './install';
import { openFirewall } from './firewall';
import { HostRouter } from './HostRouter';
import { RemoteConnection } from './remote/connection';
import { SavedHosts, viewOf } from './remote/hosts';
import { LocalNotices } from './remote/localNotices';
import { uploadFile } from './remote/upload';
import { DRAG_MAX_BYTES, DragCache } from './transfers/dragOut';
import { TransferManager } from './transfers/TransferManager';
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
  const startHidden = process.argv.includes(BACKGROUND_ARG);

  /** Another start of Atelier (this copy or another one): show the window, open the folder it was given. */
  const onAnotherStart = ({ argv, cwd }: Forwarded) => {
    const dir = directoryArg(argv, cwd);
    if (argv.includes(BACKGROUND_ARG) && !dir) return; // the login item, while Atelier already runs
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      if (dir) send(win, 'app:open-project', dir);
    } else if (dir) pendingOpen = dir;
  };
  app.on('second-instance', (_e, argv, cwd) => onAnotherStart({ argv, cwd }));

  // One host per OS user, whichever copy of Atelier runs it. The copy that just installed Atelier is still quitting
  // when the installed one starts (--handoff): it waits for the lock.
  const hostLock = await acquireHostLock(onAnotherStart, process.argv.includes('--handoff') ? 20_000 : 0);
  if (!hostLock) {
    await forwardToHost(hostLockPath(), { argv: process.argv, cwd: process.cwd() });
    log.info('another Atelier host runs for this user: forwarded to it');
    app.quit();
    return;
  }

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
  // eslint-disable-next-line prefer-const
  let router: HostRouter | undefined;
  /** A local terminal's notification clicked while remote: shown once the window is back on this computer. */
  let pendingActivation: string | null = null;
  // eslint-disable-next-line prefer-const
  let connection: RemoteConnection;
  const localNotices = new LocalNotices({
    settings: () => settings.get(),
    lang: () => resolveLang(settings.get().language, app.getLocale()),
    workspace: () => host.workspace.get(),
    show: (req, activate) => void notifier.show(req, activate),
    activate: (id) => {
      pendingActivation = id;
      connection.disconnect();
    },
  });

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
    // While the window shows another Atelier, this computer's events only raise its notifications.
    emit: (channel, ...args) => {
      if (router?.isLocal() ?? true) send(win, channel, ...args);
      else localNotices.handle(channel, args);
    },
    hasView: () => !!win,
    onTerminalGone: (id) => notifier.closeFor(id),
  });
  // End-to-end tests (a throwaway profile) drive the host the way Claude Code's hooks do.
  if (process.env.ATELIER_USER_DATA) (globalThis as Record<string, unknown>).__atelierHost = host;
  router = new HostRouter(host);
  router.register();

  // ───────────── This window on another Atelier ─────────────
  /** The window's terminal port while it shows a remote host (its frames travel over the connection). */
  let remotePort: Electron.MessagePortMain | null = null;
  const savedHosts = new SavedHosts(userData);
  connection = new RemoteConnection({
    hosts: savedHosts,
    appVersion: app.getVersion(),
    switched: () => {
      // The transfers went through the old link: they stop (the window lists them as cancelled after the reload).
      transfers.cancelAll('host-changed');
      dragCache.clear();
      win?.webContents.reload();
    },
    stateChanged: (s) => {
      send(win, 'remote:connection', s);
      visibility();
    },
    event: (channel, args) => {
      if (win && !win.isDestroyed() && Object.prototype.hasOwnProperty.call(HOST_EVENTS, channel))
        win.webContents.send(channel, ...args);
    },
    pty: (f) => remotePort?.postMessage(f),
  });
  router.useConnection(connection);

  // ───────────── Explorer transfers (this computer ↔ the window's host) ─────────────
  const hostPlatform = () => connection.hostInfo()?.platform ?? process.platform;
  const transfers = new TransferManager({
    call: (channel, args) => Promise.resolve(router!.call(channel, args)) as never,
    isLocal: () => router!.isLocal(),
    hostPlatform,
    // End-to-end tests (a throwaway profile only) fetch into a folder of their own.
    downloadsDir: () =>
      (process.env.ATELIER_USER_DATA && process.env.ATELIER_DOWNLOADS) || app.getPath('downloads'),
    emit: (t) => send(win, 'files:transfer', t),
  });
  const dragCache = new DragCache(
    (src, target, meta) => transfers.fetchQuiet(src, target, meta),
    (path) => hostBasename(hostPlatform(), path),
  );

  // ───────────── Remote access to this host ─────────────
  /** Remote clients now (this host's figures are sampled while one looks). */
  let remoteClients = 0;
  const remote = await startRemote({
    host,
    dir: join(userData, 'remote'),
    hostInfo: () => hostInfoFor(app.getVersion()),
    changed: (r) => {
      const status = r.status();
      remoteClients = status.clients.length;
      send(win, 'remote:changed', status);
      visibility();
    },
  });
  const updater = startUpdater((s) => send(win, 'update:status', s));

  // ───────────── Window, tray ─────────────
  const dark = nativeTheme.shouldUseDarkColors;
  win = createMainWindow(userData, dark, !startHidden);
  const showWindow = () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  const tray = new BackgroundTray(
    join(__dirname, '../../resources/icon.png'),
    () => resolveLang(settings.get().language, app.getLocale()),
    showWindow,
    () => requestQuit(),
  );
  const inBackground = () => settings.get().keepRunningInBackground || startHidden;
  if (inBackground()) tray.show();
  applyLoginItem(settings.get().startAtLogin && settings.get().keepRunningInBackground);
  if (portableExe) setWindowAppDetails(win, portableExe, APP_ID);
  const devUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
  const pageUrl = devUrl ?? pathToFileURL(join(__dirname, '../renderer/index.html')).href;
  setTrustedOrigin((url) => url.startsWith(devUrl ?? pageUrl.replace(/index\.html$/, '')));

  win.webContents.on('did-finish-load', () => {
    send(win, 'update:status', updater.status());
    // A reload loses every xterm, not the shells: the renderer attaches to its terminals again.
    const { port1, port2 } = new MessageChannelMain();
    remotePort?.close();
    remotePort = null;
    const remoteClient = connection.remote();
    if (remoteClient) {
      // This computer's terminals keep running unwatched (their screens are kept on the host).
      host.terminals.removeView('local');
      remotePort = port1;
      port1.on('message', (e) => remoteClient.sendPty(e.data as PtyFrame));
      port1.start();
    } else host.attachPort(port1);
    win?.webContents.postMessage('pty:port', null, [port2]);
  });
  win.webContents.on('render-process-gone', (_e, d) => {
    log.error('renderer gone', d.reason);
    if (d.reason !== 'clean-exit') win?.webContents.reload();
  });
  // This host's figures are sampled while someone looks: its own window (showing it), or a remote client.
  function visibility(): void {
    host.stats.setActive(
      (!!win && win.isVisible() && !win.isMinimized() && (router?.isLocal() ?? true)) || remoteClients > 0,
    );
  }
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
  /** Quitting for real: the page may ask about running programs first (and the user may cancel). */
  const requestQuit = () => {
    if (quitting) return;
    // A crashed page can't answer: quit directly.
    if (!win || win.webContents.isCrashed()) return finishQuit(false);
    if (win.isVisible() || inBackground()) showWindow();
    closeAcked = false;
    send(win, 'app:closing');
    // A page that is still booting or hung never answers: don't keep the window open forever.
    setTimeout(() => !closeAcked && !quitting && finishQuit(false), 3000);
  };
  win.on('close', (e) => {
    if (quitting) return;
    if (!win || win.webContents.isCrashed()) return;
    e.preventDefault();
    // In the background: the window goes, the terminals stay (Quit is in the tray).
    if (inBackground()) {
      win.hide();
      tray.show();
      return;
    }
    requestQuit();
  });
  /** `restart`: the user chose "Restart" on a downloaded update. A plain quit installs it too, silently. */
  /** Shells, hub and stores stopped: the process may exit. */
  let shutDown = false;
  /** Everything the host runs is stopped one shell at a time (or after QUIT_KILL_WAIT_MS). */
  const shutdown = (): Promise<void> => {
    quitting = true;
    settings.flushPending();
    remote.stop();
    transfers.cancelAll();
    dragCache.clear();
    const stopped = host.stop();
    notifier.closeAll();
    tray.hide();
    hostLock.release();
    return Promise.race([stopped, new Promise<void>((r) => setTimeout(r, QUIT_KILL_WAIT_MS))]);
  };
  const finishQuit = (restart: boolean) => {
    if (quitting) return;
    // Windows kills the shells one at a time (PtyManager.ptyQueue): the window goes now, the process once they are
    // gone (or after QUIT_KILL_WAIT_MS).
    win?.hide();
    void shutdown().then(() => {
      shutDown = true;
      updater.apply(restart);
      win?.destroy();
      app.quit();
    });
  };
  // Any other way out (the window destroyed, a crashed page, the system) stops the shells the same way first:
  // ConPTY shells killed all at once by the process exiting can hang it (see PtyManager.ptyQueue).
  app.on('will-quit', (e) => {
    if (shutDown) return;
    e.preventDefault();
    if (quitting) return; // finishQuit is on it
    void shutdown().then(() => {
      shutDown = true;
      app.quit();
    });
  });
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
    install: installState(),
  }));
  handle('settings:load', () => settings.get());
  handle('settings:save', (patch) => {
    const next = parseSettings({ ...settings.get(), ...patch });
    const before = settings.get();
    settings.set(next);
    nativeTheme.themeSource = next.theme;
    if (next.keepRunningInBackground || startHidden) tray.show();
    else tray.hide();
    if (next.language !== before.language) tray.refresh();
    if (
      next.startAtLogin !== before.startAtLogin ||
      next.keepRunningInBackground !== before.keepRunningInBackground
    )
      applyLoginItem(next.startAtLogin && next.keepRunningInBackground);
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
  handle('shell:open-path', (path) =>
    typeof path === 'string' && path ? shell.openPath(path) : Promise.resolve('invalid path'),
  );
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
  handle('host:info', () => {
    const info = connection.hostInfo();
    if (info)
      return {
        remote: true,
        name: info.name,
        hostname: info.hostname,
        platform: info.platform,
        home: info.home,
      };
    return {
      remote: false,
      name: hostname(),
      hostname: hostname(),
      platform: process.platform,
      home: homedir(),
    };
  });
  handle('remote:connect', (req) => connection.connect(req));
  handle('remote:disconnect', () => connection.disconnect());
  handle('remote:connection', () => connection.state());
  handle('remote:hosts', () => savedHosts.list().map(viewOf));
  handle('remote:forget', (id) => {
    savedHosts.forget(String(id));
    return savedHosts.list().map(viewOf);
  });
  handle('files:to-host', async (paths) => {
    const list = (Array.isArray(paths) ? paths : [])
      .filter((p): p is string => typeof p === 'string')
      .slice(0, 50);
    const client = connection.remote();
    if (!client) return list;
    const out: (string | null)[] = [];
    for (const p of list) out.push(await uploadFile(client, p).catch(() => null));
    return out;
  });
  handle('files:plan-download', (req) => transfers.planDownload(req?.paths, String(req?.folderName ?? '')));
  handle('files:plan-upload', (req) => transfers.planUpload(req?.sources, String(req?.destDir ?? '')));
  handle('files:start', (planId, choices) => transfers.start(String(planId), choices ?? {}));
  handle('files:cancel', (id) => transfers.cancel(String(id)));
  handle('files:clear', () => transfers.clearFinished());
  handle('files:transfers', () => transfers.transfers());
  handle('files:pick-upload', async (kind) => {
    const r = await dialog.showOpenDialog(win!, {
      properties: kind === 'folder' ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
    });
    return r.canceled ? null : r.filePaths;
  });
  handle('files:show', (path) => {
    if (typeof path === 'string' && existsSync(path)) shell.showItemInFolder(path);
  });
  const dragIcon = () =>
    nativeImage.createFromPath(join(__dirname, '../../resources/icon.png')).resize({ width: 32, height: 32 });
  handle('files:drag-out', (req) => {
    if (!win || typeof req?.path !== 'string') return false;
    // This computer's own file (or folder): dragged as it is.
    const file = router!.isLocal() ? (existsSync(req.path) ? req.path : null) : dragCache.get(req);
    if (!file) {
      if (!router!.isLocal() && req.size <= DRAG_MAX_BYTES) void dragCache.prefetch(req);
      return false;
    }
    win.webContents.startDrag({ file, icon: dragIcon() });
    return true;
  });
  handle('files:prefetch', (req) => (router!.isLocal() ? false : dragCache.prefetch(req)));
  // The page asks once it listens (an event sent while it boots would be lost).
  handle('app:take-open', () => {
    const dir = pendingOpen;
    pendingOpen = null;
    return dir;
  });
  handle('app:take-activation', () => {
    const id = pendingActivation;
    pendingActivation = null;
    return id;
  });
  handle('remote:status', () => remote.status());
  handle('remote:configure', (patch) =>
    remote.configure({
      ...(typeof patch?.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch?.bind === 'string' ? { bind: patch.bind } : {}),
      ...(typeof patch?.port === 'number' ? { port: patch.port } : {}),
    }),
  );
  handle('remote:set-password', (pw) => remote.setPassword(pw));
  handle('remote:revoke', (id) => remote.revoke(String(id)));
  handle('remote:kick', (id) => remote.kick(String(id)));
  handle('remote:open-firewall', () => openFirewall(remote.status().config.port));
  handle('app:install', async () => {
    if (installState().state !== 'available') return { ok: false, error: 'unsupported' };
    // Everything on disk first (the host saves the screens as it stops the shells), then copy and hand over.
    quitting = true;
    settings.flushPending();
    remote.stop();
    await Promise.race([host.stop(), new Promise((r) => setTimeout(r, QUIT_KILL_WAIT_MS))]);
    try {
      const exe = installCopy(dataInfo.dir, APP_ID);
      notifier.closeAll();
      tray.hide();
      hostLock.release();
      launchInstalled(exe);
      shutDown = true;
      win?.destroy();
      app.quit();
      return { ok: false, error: 'restarting' };
    } catch (err) {
      log.error('install failed', err);
      // Nothing was handed over: this copy carries on (its shells start again as the window attaches).
      app.relaunch();
      app.exit(0);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  if (devUrl) await win.loadURL(devUrl);
  else await win.loadFile(join(__dirname, '../renderer/index.html'));

  // Closed projects keep their terminals' snapshots (reopening them restores the screens); the library starts.
  host.startBackground();
}

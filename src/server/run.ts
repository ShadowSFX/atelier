import { mkdirSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { QUIT_KILL_WAIT_MS } from '@shared/constants';
import { resolveLang } from '@shared/i18n';
import { parseSettings, type Settings } from '@shared/settings';
import { HostCore } from '../host/HostCore';
import { acquireHostLock } from '../host/hostLock';
import { log, setHostLogger } from '../host/log';
import { hostInfoFor, startRemote } from '../host/remote/compose';
import { JsonStore } from '../host/store/JsonStore';
import { startAdmin, type ServerStatus } from './admin';
import { mergeable, loginEnv } from './loginEnv';
import { serverLogger } from './log';
import { adminSocketPath, dataDir, systemLocale } from './paths';

/** Exit codes systemd acts on (atelier-server.service): 4 is not restarted, 75 is (a new version waits). */
export const EXIT_LOCKED = 4;
export const EXIT_RESTART = 75;

export interface RunOptions {
  version: string;
  /** The app's root (out/main/… inside it): the agent scripts Claude Code runs. */
  appPath: string;
  execPath: string;
  /** How often a pending restart checks whether the server is idle. */
  idleCheckMs?: number;
}

export interface RunningServer {
  /** Resolves with the exit code once the server has stopped (a signal, or an idle restart). */
  stopped: Promise<number>;
  stop(code?: number): Promise<number>;
  host: HostCore;
}

/**
 * The Linux server (`atelier-server run`): the host with no window, reached through remote access and administered
 * with its command line. Started by systemd as the account setup chose; plain Node (Atelier's own executable with
 * ELECTRON_RUN_AS_NODE=1).
 */
export async function runServer(opts: RunOptions): Promise<RunningServer | number> {
  setHostLogger(serverLogger());
  const started = Date.now();
  // Its terminals would be root shells reachable from the network: the account is chosen by setup.
  if (process.getuid?.() === 0 && !process.env.ATELIER_USER_DATA) {
    log.error('the Atelier server does not run as root: choose its account with "sudo atelier-server setup"');
    return EXIT_LOCKED;
  }
  if (process.platform === 'linux' && !process.env.ATELIER_USER_DATA) {
    const env = await loginEnv();
    if (env) Object.assign(process.env, mergeable(env));
    else log.warn("the login shell's environment could not be read: keeping the service's");
  }
  const userData = dataDir();
  mkdirSync(userData, { recursive: true });

  const lock = await acquireHostLock(() => undefined);
  if (!lock) {
    log.error('Atelier already runs for this account (the desktop app, or another server): not starting');
    return EXIT_LOCKED;
  }

  const settings = new JsonStore<Settings>(join(userData, 'settings.json'), parseSettings);
  // No screen: each terminal's browser runs headless whatever the settings say.
  const hostSettings = (): Settings => ({ ...settings.get(), browserHeadless: true });
  const lang = () => resolveLang(settings.get().language, systemLocale());
  let clients = 0;
  const host = await HostCore.start({
    userData,
    execPath: opts.execPath,
    appPath: opts.appPath,
    settings: hostSettings,
    lang,
    protectedPaths: () => [userData, dirname(opts.execPath), opts.appPath],
    appMemory: () => process.memoryUsage().rss,
    // No window: remote clients get the events through host.subscribe.
    emit: () => undefined,
    hasView: () => clients > 0,
  });
  const remote = await startRemote({
    host,
    dir: join(userData, 'remote'),
    hostInfo: () => hostInfoFor(opts.version, true),
    changed: (r) => {
      clients = r.status().clients.length;
      // The figures are sampled while someone looks.
      host.stats.setActive(clients > 0);
    },
    retryMs: 15_000,
  });

  let restartPending = false;
  let idleTimer: NodeJS.Timeout | null = null;
  let resolveStopped!: (code: number) => void;
  const stopped = new Promise<number>((r) => (resolveStopped = r));
  let stopping: Promise<number> | null = null;

  const status = (): ServerStatus => ({
    ...remote.status(),
    version: opts.version,
    pid: process.pid,
    user: userInfo().username,
    dataDir: userData,
    startedAt: started,
    terminals: host.ptys.pids().size,
    restartPending,
  });
  const idle = () => clients === 0 && host.stats.busy([...host.ptys.pids().keys()]).length === 0;
  const admin = await startAdmin(adminSocketPath(), {
    remote,
    status,
    restartWhenIdle: () => {
      if (restartPending) return;
      restartPending = true;
      log.info('restart when idle: waiting until nobody is connected and nothing runs in the terminals');
      idleTimer = setInterval(() => {
        if (idle()) void stop(EXIT_RESTART);
      }, opts.idleCheckMs ?? 30_000);
    },
  });

  /** Everything stopped in order: the shells one at a time (or after QUIT_KILL_WAIT_MS), the stores flushed. */
  const stop = (code = 0): Promise<number> => {
    stopping ??= (async () => {
      if (idleTimer) clearInterval(idleTimer);
      admin.close();
      remote.stop();
      await Promise.race([host.stop(), new Promise<void>((r) => setTimeout(r, QUIT_KILL_WAIT_MS))]);
      settings.flushPending();
      lock.release();
      log.info(code === EXIT_RESTART ? 'stopped to restart with the new version' : 'stopped');
      resolveStopped(code);
      return code;
    })();
    return stopping;
  };

  host.startBackground();
  log.info(`Atelier server ${opts.version} running as ${userInfo().username}, data in ${userData}`);
  return { stopped, stop, host };
}

import { homedir, tmpdir, userInfo } from 'node:os';
import { join, posix } from 'node:path';

/** The systemd unit, its runtime folder (RuntimeDirectory=) and the drop-in setup writes the account in. */
export const SERVICE = 'atelier-server';
export const SERVICE_RUNTIME = '/run/atelier-server';
export const DROP_IN = '/etc/systemd/system/atelier-server.service.d/account.conf';
export const UNIT_PATHS = [
  '/lib/systemd/system/atelier-server.service',
  '/usr/lib/systemd/system/atelier-server.service',
];

type Env = Record<string, string | undefined>;

/** The locale the command line and the host's own texts follow (no window, no Electron locale). */
export function systemLocale(env: Env = process.env): string {
  return env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || 'en';
}

/** The account's Atelier data: the same folder the desktop app uses on Linux (Electron's userData for "Atelier"). */
export function dataDir(env: Env = process.env): string {
  if (env.ATELIER_USER_DATA) return env.ATELIER_USER_DATA;
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Atelier');
}

function uid(): string {
  try {
    return String(userInfo().uid >= 0 ? userInfo().uid : userInfo().username).replace(/[^A-Za-z0-9_-]/g, '');
  } catch {
    return 'user';
  }
}

/** Where the running server listens for its command line (a folder only the account can enter). */
export function adminSocketPath(env: Env = process.env, platform: string = process.platform): string {
  if (env.ATELIER_ADMIN_SOCKET) return env.ATELIER_ADMIN_SOCKET;
  if (platform === 'win32') return `\\\\.\\pipe\\atelier-server-${uid()}`;
  const runtime = env.RUNTIME_DIRECTORY?.split(':')[0];
  if (runtime) return posix.join(runtime, 'admin.sock');
  return posix.join(
    env.XDG_RUNTIME_DIR || posix.join(tmpdir(), `atelier-server-${uid()}`),
    SERVICE,
    'admin.sock',
  );
}

/** Where the command line looks for the server: the service's socket first, then one started by hand. */
export function adminSocketCandidates(env: Env = process.env, platform: string = process.platform): string[] {
  if (env.ATELIER_ADMIN_SOCKET) return [env.ATELIER_ADMIN_SOCKET];
  if (platform === 'win32') return [adminSocketPath(env, platform)];
  const own = adminSocketPath({ ...env, RUNTIME_DIRECTORY: undefined }, platform);
  return [posix.join(SERVICE_RUNTIME, 'admin.sock'), own];
}

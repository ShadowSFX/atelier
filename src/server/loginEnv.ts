import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { userInfo } from 'node:os';

/** What the service's own environment says and the login shell must not change. */
const KEEP = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
  'PS1',
  'TERM',
  'INVOCATION_ID',
  'JOURNAL_STREAM',
  'RUNTIME_DIRECTORY',
  'NOTIFY_SOCKET',
  'SYSTEMD_EXEC_PID',
  'MANAGERPID',
  'ELECTRON_RUN_AS_NODE',
  'ATELIER_USER_DATA',
  'ATELIER_ADMIN_SOCKET',
]);

/** "KEY=value\0KEY=value…" between two markers (whatever the profile prints around it is ignored). */
export function parseEnvDump(out: string, marker: string): Record<string, string> | null {
  const a = out.indexOf(marker);
  const b = out.lastIndexOf(marker);
  if (a < 0 || b <= a) return null;
  const env: Record<string, string> = {};
  for (const entry of out.slice(a + marker.length, b).split('\0')) {
    const eq = entry.indexOf('=');
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/** The login environment's variables to add to this process (PATH from ~/.profile, ~/.bashrc…). */
export function mergeable(login: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(login))
    if (!KEEP.has(k) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) out[k] = v;
  return out;
}

/**
 * The account's login environment, as a terminal would have it. A service starts with systemd's short PATH: without
 * this, `claude` in ~/.local/bin, or anything a profile adds, would not be found (which()). Null when the shell fails
 * or takes too long (a profile waiting for input): the service's environment is kept.
 */
export function loginEnv(timeoutMs = 10_000): Promise<Record<string, string> | null> {
  let shell = process.env.SHELL;
  try {
    shell ||= userInfo().shell ?? undefined;
  } catch {
    /* no passwd entry */
  }
  if (!shell || /nologin|false$/.test(shell)) return Promise.resolve(null);
  const marker = `__ATELIER_ENV_${randomBytes(6).toString('hex')}__`;
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (v: Record<string, string> | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const child = spawn(
      shell,
      ['-l', '-i', '-c', `printf '%s' '${marker}'; env -0; printf '%s' '${marker}'`],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: process.env,
      },
    );
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      out += d;
      if (out.length > 4 * 1024 * 1024) child.kill('SIGKILL');
    });
    child.on('error', () => finish(null));
    child.on('close', () => finish(parseEnvDump(out, marker)));
  });
}

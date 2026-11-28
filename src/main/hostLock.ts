import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { log } from './log';

/** What a second copy of Atelier asks the running one to do (show its window, open a folder). */
export interface Forwarded {
  argv: string[];
  cwd: string;
}

/**
 * One Atelier host per OS user, whichever copy runs it (the portable exe on the desktop, the installed one): two hosts
 * would resume the same Claude sessions and fight over the remote-access port. Electron's own single-instance lock is
 * per data folder, so it can't tell those copies apart. A throwaway profile (end-to-end tests) has its own lock.
 */
export function hostLockPath(): string {
  const user = (process.platform === 'win32' ? userInfo().username : String(userInfo().uid)).replace(
    /[^A-Za-z0-9_-]/g,
    '',
  );
  const scope = process.env.ATELIER_USER_DATA
    ? '-' + createHash('sha256').update(process.env.ATELIER_USER_DATA).digest('hex').slice(0, 12)
    : '';
  if (process.platform === 'win32') return `\\\\.\\pipe\\atelier-host-${user}${scope}`;
  return join(process.env.XDG_RUNTIME_DIR || tmpdir(), `atelier-host-${user}${scope}.sock`);
}

function listen(path: string, onMessage: (m: Forwarded) => void): Promise<Server | null> {
  return new Promise((resolve) => {
    const server = createServer((socket) => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (d: string) => {
        buf += d;
        if (buf.length > 64 * 1024) return void socket.destroy();
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        try {
          const m = JSON.parse(buf.slice(0, nl)) as Forwarded;
          if (Array.isArray(m.argv) && typeof m.cwd === 'string') onMessage(m);
        } catch {
          /* not ours */
        }
        socket.end();
      });
      socket.on('error', () => socket.destroy());
    });
    server.once('error', () => resolve(null));
    server.listen(path, () => resolve(server));
  });
}

/** Tells the running host what this copy was started for. False when no host answered. */
export function forwardToHost(path: string, m: Forwarded): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path, () => socket.end(JSON.stringify(m) + '\n', () => resolve(true)));
    socket.on('error', () => resolve(false));
    socket.setTimeout(3000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/**
 * Takes the host lock. Null: another host holds it. `waitMs`: keep trying that long (the copy that just installed
 * Atelier is still quitting). A leftover socket file of a crashed host (Linux) is removed.
 */
export async function acquireHostLock(
  onMessage: (m: Forwarded) => void,
  waitMs = 0,
): Promise<{ release(): void } | null> {
  const path = hostLockPath();
  const until = Date.now() + waitMs;
  for (;;) {
    let server = await listen(path, onMessage);
    if (!server && process.platform !== 'win32') {
      // Nobody answers on the socket: a crashed host left it behind.
      const alive = await new Promise<boolean>((resolve) => {
        const s = connect(path, () => (s.destroy(), resolve(true)));
        s.on('error', () => resolve(false));
      });
      if (!alive) {
        rmSync(path, { force: true });
        server = await listen(path, onMessage);
      }
    }
    if (server) {
      const s = server;
      return {
        release: () => {
          s.close();
          if (process.platform !== 'win32') rmSync(path, { force: true });
        },
      };
    }
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, 300));
  }
}

export function logLock(held: boolean): void {
  if (!held) log.info('another Atelier host runs for this user: forwarding to it');
}

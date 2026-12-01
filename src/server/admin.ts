import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { connect, createServer, isIP, type Server } from 'node:net';
import { dirname } from 'node:path';
import type { RemoteAdminStatus } from '@shared/remote';
import { log } from '../host/log';
import type { RemoteServer } from '../host/remote/RemoteServer';

/** What `atelier-server status` shows: remote access, plus the server itself. */
export interface ServerStatus extends RemoteAdminStatus {
  version: string;
  pid: number;
  user: string;
  dataDir: string;
  startedAt: number;
  terminals: number;
  /** `restart-when-idle` asked: the server restarts once nobody is connected and nothing runs. */
  restartPending: boolean;
}

export type AdminRequest =
  | { op: 'status' }
  | { op: 'configure'; patch: { enabled?: boolean; bind?: string; port?: number } }
  | { op: 'set-password'; password: string }
  | { op: 'revoke'; id: string }
  | { op: 'kick'; id: string }
  | { op: 'restart-when-idle' };

export type AdminResponse = { ok: true; status: ServerStatus } | { ok: false; error: AdminError };
export type AdminError = 'bad-request' | 'password-short' | 'bad-bind' | 'bad-port' | 'unknown-id' | 'failed';

const MAX_REQUEST = 64 * 1024;

export interface AdminDeps {
  remote: RemoteServer;
  status: () => ServerStatus;
  restartWhenIdle: () => void;
}

/** One request, checked: what the command line may ask of the running server. */
export async function handleAdmin(deps: AdminDeps, raw: unknown): Promise<AdminResponse> {
  const req = raw as Partial<AdminRequest> & Record<string, unknown>;
  const ok = (): AdminResponse => ({ ok: true, status: deps.status() });
  const fail = (error: AdminError): AdminResponse => ({ ok: false, error });
  switch (req?.op) {
    case 'status':
      return ok();
    case 'configure': {
      const p = (req.patch ?? {}) as Record<string, unknown>;
      const patch: { enabled?: boolean; bind?: string; port?: number } = {};
      if (p.enabled !== undefined) {
        if (typeof p.enabled !== 'boolean') return fail('bad-request');
        patch.enabled = p.enabled;
      }
      if (p.bind !== undefined) {
        if (typeof p.bind !== 'string' || isIP(p.bind) === 0) return fail('bad-bind');
        patch.bind = p.bind;
      }
      if (p.port !== undefined) {
        if (typeof p.port !== 'number' || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535)
          return fail('bad-port');
        patch.port = p.port;
      }
      await deps.remote.configure(patch);
      return ok();
    }
    case 'set-password':
      if (typeof req.password !== 'string') return fail('bad-request');
      try {
        await deps.remote.setPassword(req.password);
      } catch {
        return fail('password-short');
      }
      return ok();
    case 'revoke':
    case 'kick': {
      if (typeof req.id !== 'string') return fail('bad-request');
      const s = deps.remote.status();
      const known =
        req.op === 'revoke' ? s.devices.some((d) => d.id === req.id) : s.clients.some((c) => c.id === req.id);
      if (!known) return fail('unknown-id');
      if (req.op === 'revoke') deps.remote.revoke(req.id);
      else deps.remote.kick(req.id);
      return ok();
    }
    case 'restart-when-idle':
      deps.restartWhenIdle();
      return ok();
    default:
      return fail('bad-request');
  }
}

/**
 * The server's command-line endpoint: a socket only the account (and root) can open, one JSON request per
 * connection. Never on the network: remote access is administered on the server itself.
 */
export async function startAdmin(path: string, deps: AdminDeps): Promise<{ close(): void }> {
  const posix = process.platform !== 'win32';
  if (posix) {
    // systemd made RuntimeDirectory= 0700; started by hand, a folder made here is made the same way (a folder that
    // was there, /tmp say, is left as it is: the socket itself is the account's only).
    if (mkdirSync(dirname(path), { recursive: true, mode: 0o700 })) chmodSync(dirname(path), 0o700);
    // The host lock is held: a socket file left here belongs to a server that is gone.
    rmSync(path, { force: true });
  }
  const server: Server = createServer((socket) => {
    let buf = '';
    socket.setEncoding('utf8');
    socket.setTimeout(30_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', (d: string) => {
      buf += d;
      if (buf.length > MAX_REQUEST) return void socket.destroy();
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      socket.removeAllListeners('data');
      let req: unknown;
      try {
        req = JSON.parse(buf.slice(0, nl));
      } catch {
        req = null;
      }
      void handleAdmin(deps, req)
        .catch((err: unknown): AdminResponse => {
          log.warn('admin request failed', err);
          return { ok: false, error: 'failed' };
        })
        .then((res) => socket.end(JSON.stringify(res) + '\n'));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (posix) chmodSync(path, 0o600);
  return {
    close: () => {
      server.close();
      if (posix) rmSync(path, { force: true });
    },
  };
}

export class AdminUnreachable extends Error {
  constructor(readonly reason: 'not-running' | 'denied') {
    super(reason);
  }
}

/** The command line's side: one request to the running server. */
export function adminRequest(path: string, req: AdminRequest, timeoutMs = 30_000): Promise<AdminResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let buf = '';
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      reject(new Error('timeout'));
    });
    socket.on('connect', () => socket.write(JSON.stringify(req) + '\n'));
    socket.on('data', (d: string) => (buf += d));
    socket.on('end', () => {
      try {
        resolve(JSON.parse(buf) as AdminResponse);
      } catch {
        reject(new Error('bad answer'));
      }
    });
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EACCES' || err.code === 'EPERM') reject(new AdminUnreachable('denied'));
      else if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED')
        reject(new AdminUnreachable('not-running'));
      else reject(err);
    });
  });
}

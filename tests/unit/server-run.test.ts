import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/host/log', () => ({
  log: { warn() {}, error() {}, info() {} },
  setHostLogger() {},
}));
const dir = mkdtempSync(join(tmpdir(), 'atelier-server-run-'));
const PASSWORD = 'server run test password';
process.env.ATELIER_USER_DATA = dir;
process.env.ATELIER_REMOTE_LISTEN = '127.0.0.1:0';
process.env.ATELIER_REMOTE_PASSWORD = PASSWORD;
process.env.ATELIER_ADMIN_SOCKET =
  process.platform === 'win32'
    ? `\\\\.\\pipe\\atelier-server-test-${process.pid}`
    : join(dir, 'run', 'admin.sock');
const { runServer, EXIT_LOCKED, EXIT_RESTART } = await import('../../src/server/run');
const { adminRequest, AdminUnreachable } = await import('../../src/server/admin');
const { RemoteHostClient } = await import('../../src/main/remote/RemoteHostClient');

afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
const admin = (op: 'status' | 'restart-when-idle') => adminRequest(process.env.ATELIER_ADMIN_SOCKET!, { op });

describe('the Linux server (atelier-server run)', () => {
  it('serves its host to remote views, answers its command line, and restarts only when idle', async () => {
    const server = await runServer({
      version: '9.9.9',
      appPath: resolve(__dirname, '../..'),
      execPath: process.execPath,
      idleCheckMs: 50,
    });
    if (typeof server === 'number') throw new Error(`not started: ${server}`);
    try {
      // One host per account: a second server (or the desktop app) doesn't start.
      expect(await runServer({ version: '9.9.9', appPath: dir, execPath: process.execPath })).toBe(
        EXIT_LOCKED,
      );

      const { port, fingerprint } = JSON.parse(
        readFileSync(join(dir, 'remote', 'listening.json'), 'utf8'),
      ) as {
        port: number;
        fingerprint: string;
      };
      const r = await RemoteHostClient.connect(
        { host: '127.0.0.1', port, fingerprint },
        { kind: 'password', password: PASSWORD },
        'Test laptop',
        '9.9.9',
      );
      if (!r.ok) throw new Error(`not connected: ${r.reason}`);
      expect(r.host).toMatchObject({ server: true, platform: process.platform, version: '9.9.9' });
      const loaded = (await r.client.call('workspace:load', [])) as { ws: { projects: unknown[] } };
      expect(loaded.ws.projects).toEqual([]);

      const s = await admin('status');
      if (!s.ok) throw new Error(s.error);
      expect(s.status).toMatchObject({
        version: '9.9.9',
        listening: true,
        terminals: 0,
        restartPending: false,
      });
      expect(s.status.clients.map((c) => c.deviceName)).toEqual(['Test laptop']);

      // An update waits: not while someone is connected.
      const queued = await admin('restart-when-idle');
      expect(queued.ok && queued.status.restartPending).toBe(true);
      let code: number | null = null;
      void server.stopped.then((c) => (code = c));
      await new Promise((res) => setTimeout(res, 300));
      expect(code).toBeNull();
      r.client.close();
      expect(await server.stopped).toBe(EXIT_RESTART);
      // Gone: the command line says the server isn't running.
      await expect(admin('status')).rejects.toBeInstanceOf(AdminUnreachable);
    } finally {
      await server.stop();
    }
  }, 60_000);
});

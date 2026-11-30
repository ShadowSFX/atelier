import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/host/log', () => ({ log: { warn() {}, error() {}, info() {} } }));
const { adminRequest, AdminUnreachable, handleAdmin, startAdmin } = await import('../../src/server/admin');
type Deps = Parameters<typeof handleAdmin>[0];

const dir = mkdtempSync(join(tmpdir(), 'atelier-admin-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function fakeDeps() {
  const calls: unknown[][] = [];
  const remote = {
    status: () => ({ devices: [{ id: 'd1' }], clients: [{ id: 'c1' }] }),
    configure: async (p: unknown) => void calls.push(['configure', p]),
    setPassword: async (pw: string) => {
      if (pw.length < 10) throw new Error('password too short');
      calls.push(['setPassword']);
    },
    revoke: (id: string) => void calls.push(['revoke', id]),
    kick: (id: string) => void calls.push(['kick', id]),
  };
  const deps = {
    remote: remote as unknown as Deps['remote'],
    status: () => ({ version: 't' }) as unknown as ReturnType<Deps['status']>,
    restartWhenIdle: () => void calls.push(['restart']),
  };
  return { deps, calls };
}

describe("the server's admin socket", () => {
  it('checks every request before acting on it', async () => {
    const { deps, calls } = fakeDeps();
    const ask = (r: unknown) => handleAdmin(deps, r);
    expect(await ask({ op: 'configure', patch: { bind: 'example.com' } })).toEqual({
      ok: false,
      error: 'bad-bind',
    });
    expect(await ask({ op: 'configure', patch: { port: 0 } })).toEqual({ ok: false, error: 'bad-port' });
    expect(await ask({ op: 'configure', patch: { port: 1.5 } })).toEqual({ ok: false, error: 'bad-port' });
    expect(await ask({ op: 'configure', patch: { enabled: 'yes' } })).toEqual({
      ok: false,
      error: 'bad-request',
    });
    expect(await ask({ op: 'set-password', password: 'short' })).toEqual({
      ok: false,
      error: 'password-short',
    });
    expect(await ask({ op: 'revoke', id: 'nope' })).toEqual({ ok: false, error: 'unknown-id' });
    expect(await ask({ op: 'kick', id: 'd1' })).toEqual({ ok: false, error: 'unknown-id' }); // a device, not a client
    expect(await ask({ op: 'shell', cmd: 'rm -rf /' })).toEqual({ ok: false, error: 'bad-request' });
    expect(await ask(null)).toEqual({ ok: false, error: 'bad-request' });
    expect(calls).toEqual([]);
    expect((await ask({ op: 'configure', patch: { bind: '::', port: 47601, enabled: true } })).ok).toBe(true);
    expect((await ask({ op: 'set-password', password: 'long enough password' })).ok).toBe(true);
    expect((await ask({ op: 'revoke', id: 'd1' })).ok).toBe(true);
    expect((await ask({ op: 'kick', id: 'c1' })).ok).toBe(true);
    expect((await ask({ op: 'restart-when-idle' })).ok).toBe(true);
    expect(calls).toEqual([
      ['configure', { bind: '::', port: 47601, enabled: true }],
      ['setPassword'],
      ['revoke', 'd1'],
      ['kick', 'c1'],
      ['restart'],
    ]);
  });

  it('answers on a socket only its account can open', async () => {
    const path =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\atelier-admin-test-${process.pid}`
        : join(dir, 'rt', 'admin.sock');
    const { deps } = fakeDeps();
    const admin = await startAdmin(path, deps);
    try {
      expect(await adminRequest(path, { op: 'status' })).toEqual({ ok: true, status: { version: 't' } });
      if (process.platform !== 'win32') {
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
      }
    } finally {
      admin.close();
    }
    await expect(adminRequest(path, { op: 'status' })).rejects.toBeInstanceOf(AdminUnreachable);
  });
});

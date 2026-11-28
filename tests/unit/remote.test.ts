import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { HostEmit, PtyFrame } from '@shared/ipc';
import { parseAddress, shortFingerprint } from '@shared/remote';

vi.mock('../../src/host/log', () => ({ log: { warn() {}, error() {}, info() {} } }));
const { AttemptLimiter, checkDevice, hashPassword, newDevice, validPassword, verifyPassword } =
  await import('../../src/host/remote/auth');
const { RemoteServer } = await import('../../src/host/remote/RemoteServer');
const { RemoteHostClient } = await import('../../src/main/remote/RemoteHostClient');

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('remote auth', () => {
  it('hashes and checks passwords', () => {
    const h = hashPassword('correct horse battery');
    expect(verifyPassword('correct horse battery', h)).toBe(true);
    expect(verifyPassword('correct horse batterY', h)).toBe(false);
    expect(validPassword('short')).toBe(false);
    expect(validPassword('long enough!')).toBe(true);
  });

  it('accepts a device token only for its device and password epoch', () => {
    const { device, token } = newDevice('Laptop\x07', 3, 0);
    expect(device.name).toBe('Laptop');
    expect(checkDevice([device], device.id, token, 3)).toBe(device);
    expect(checkDevice([device], device.id, token + 'x', 3)).toBeNull();
    expect(checkDevice([device], device.id, token, 4)).toBeNull(); // the password changed
    expect(checkDevice([], device.id, token, 3)).toBeNull(); // revoked
  });

  it('slows down failed sign-ins, then locks for a while', () => {
    let now = 0;
    const l = new AttemptLimiter(() => now);
    for (let i = 0; i < 5; i++) l.failed();
    expect(l.wait()).toBe(0);
    l.failed();
    expect(l.wait()).toBe(1000);
    for (let i = 0; i < 20; i++) l.failed();
    expect(l.wait()).toBe(15 * 60_000);
    now += 15 * 60_000;
    expect(l.wait()).toBe(0);
    l.succeeded();
    l.failed();
    expect(l.wait()).toBe(0);
  });

  it('reads addresses', () => {
    expect(parseAddress('server.tail1234.ts.net')).toEqual({ host: 'server.tail1234.ts.net', port: 47600 });
    expect(parseAddress('wss://10.0.0.5:5000/')).toEqual({ host: '10.0.0.5', port: 5000 });
    expect(parseAddress('[fd7a::1]:47601')).toEqual({ host: 'fd7a::1', port: 47601 });
    expect(parseAddress('bad host')).toBeNull();
    expect(parseAddress('h:99999')).toBeNull();
    expect(shortFingerprint('AA:BB:CC:DD:EE:FF:00:11:22:33')).toBe('AA:BB:CC:DD:EE:FF:00:11');
  });
});

/** Just what RemoteServer uses of the host. */
function fakeHost() {
  const listeners = new Set<HostEmit>();
  const views = new Map<string, { post(f: unknown): void }>();
  const attaches: [unknown, string][] = [];
  return {
    attaches,
    views,
    emit: ((c: string, ...a: unknown[]) =>
      listeners.forEach((l) => (l as (...x: unknown[]) => void)(c, ...a))) as HostEmit,
    host: {
      handlers: {
        'workspace:load': () => ({ ws: { version: 1, projects: [], activeProjectId: null }, rev: 7 }),
      },
      subscribe: (l: HostEmit) => (listeners.add(l), () => void listeners.delete(l)),
      terminals: {
        addView: (id: string, port: { postMessage(f: unknown): void }) => {
          views.set(id, { post: (f: unknown) => port.postMessage(f) });
          return () => void views.delete(id);
        },
        attach: async (req: unknown, viewId: string) => (
          attaches.push([req, viewId]),
          { ok: false, error: 'test' }
        ),
      },
    },
  };
}

async function startServer() {
  const dir = mkdtempSync(join(tmpdir(), 'atelier-remote-'));
  dirs.push(dir);
  const fake = fakeHost();
  const server = new RemoteServer({
    host: fake.host as never,
    dir,
    hostInfo: () => ({
      name: 'srv',
      hostname: 'srv',
      platform: 'win32',
      home: 'C:\\Users\\x',
      version: '9.9.9',
    }),
    changed: () => undefined,
  });
  await server.start();
  expect(server.status().listening).toBe(false); // no password yet
  await server.setPassword('correct horse battery');
  const st = await server.configure({ enabled: true, bind: '127.0.0.1', port: 0 });
  expect(st.listening).toBe(true);
  return { server, fake, port: server.port(), fingerprint: st.fingerprint! };
}

describe('remote access', () => {
  it('pins the certificate, signs in with the password, then with the device token', async () => {
    const { server, port, fingerprint } = await startServer();
    const target = { host: '127.0.0.1', port, fingerprint: null as string | null };
    const pw = { kind: 'password' as const, password: 'correct horse battery' };
    // Nothing pinned: the client learns the fingerprint and sends nothing.
    const first = await RemoteHostClient.connect(target, pw, 'Laptop', '1.0.0');
    expect(first).toEqual({ ok: false, reason: 'fingerprint', fingerprint });
    // A different pinned fingerprint is refused before the password goes out.
    const wrong = await RemoteHostClient.connect({ ...target, fingerprint: 'AA:BB' }, pw, 'Laptop', '1.0.0');
    expect(wrong).toMatchObject({ ok: false, reason: 'mismatch' });
    const bad = await RemoteHostClient.connect(
      { ...target, fingerprint },
      { ...pw, password: 'nope nope nope' },
      'L',
      '1',
    );
    expect(bad).toMatchObject({ ok: false, reason: 'password' });
    const ok = await RemoteHostClient.connect({ ...target, fingerprint }, pw, 'Laptop', '1.0.0');
    if (!ok.ok) throw new Error('sign-in failed: ' + ok.reason);
    expect(ok.host.name).toBe('srv');
    expect(ok.device).toBeDefined();
    expect(server.status().clients).toHaveLength(1);
    expect(server.status().devices.map((d) => d.name)).toEqual(['Laptop']);
    ok.client.close();
    const again = await RemoteHostClient.connect(
      { ...target, fingerprint },
      { kind: 'device', ...ok.device! },
      'Laptop',
      '1',
    );
    expect(again.ok).toBe(true);
    if (again.ok) again.client.close();
    server.stop();
  });

  it('serves host channels only, routes terminals to the view, and forwards events', async () => {
    const { server, fake, port, fingerprint } = await startServer();
    const r = await RemoteHostClient.connect(
      { host: '127.0.0.1', port, fingerprint },
      { kind: 'password', password: 'correct horse battery' },
      'L',
      '1',
    );
    if (!r.ok) throw new Error(r.reason);
    const c = r.client;
    expect(await c.call('workspace:load', [])).toMatchObject({ rev: 7 });
    await expect(c.call('app:install', [])).rejects.toThrow('unknown channel');
    await expect(c.call('remote:set-password', ['x'])).rejects.toThrow('unknown channel');
    await expect(c.call('__proto__', [])).rejects.toThrow('unknown channel');
    await c.call('term:attach', [{ terminalId: 't1' }]);
    expect(fake.attaches[0]![1]).toMatch(/^remote:/);
    const events: unknown[] = [];
    c.on('event', (ch, args) => events.push([ch, args]));
    fake.emit('claude:status', { terminalId: 't1', state: 'busy', queued: 0 });
    const frames: PtyFrame[] = [];
    c.on('pty', (f) => frames.push(f));
    [...fake.views.values()][0]!.post({ t: 'data', id: 't1', d: 'hi', s: 2 });
    await expect.poll(() => events.length).toBe(1);
    await expect.poll(() => frames.length).toBe(1);
    expect(frames[0]).toEqual({ t: 'data', id: 't1', d: 'hi', s: 2 });
    server.stop();
  });

  it('drops devices when revoked or when the password changes', async () => {
    const { server, port, fingerprint } = await startServer();
    const target = { host: '127.0.0.1', port, fingerprint };
    const pw = { kind: 'password' as const, password: 'correct horse battery' };
    const a = await RemoteHostClient.connect(target, pw, 'A', '1');
    if (!a.ok) throw new Error(a.reason);
    const closed = new Promise<number>((res) => a.client.on('closed', (code) => res(code)));
    server.revoke(a.device!.id);
    expect(await closed).toBe(4003);
    expect(await RemoteHostClient.connect(target, { kind: 'device', ...a.device! }, 'A', '1')).toMatchObject({
      reason: 'device',
    });
    const b = await RemoteHostClient.connect(target, pw, 'B', '1');
    if (!b.ok) throw new Error(b.reason);
    b.client.close();
    await server.setPassword('another long password');
    expect(server.status().devices).toEqual([]);
    const port2 = server.port();
    expect(
      await RemoteHostClient.connect({ ...target, port: port2 }, { kind: 'device', ...b.device! }, 'B', '1'),
    ).toMatchObject({ reason: 'device' });
    server.stop();
  });
});

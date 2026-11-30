import { describe, expect, it } from 'vitest';
import type { AdminRequest, AdminResponse, ServerStatus } from '../../src/server/admin';
import { AdminUnreachable } from '../../src/server/admin';
import { adminCommand, parseArgs, type Io } from '../../src/server/cli';

function io(lang: 'es' | 'en' = 'en') {
  const out: string[] = [];
  const err: string[] = [];
  const x: Io = { out: (s) => void out.push(s), err: (s) => void err.push(s), lang };
  return { io: x, out, err };
}

const status: ServerStatus = {
  config: { enabled: true, bind: '100.64.0.9', port: 47600 },
  listening: true,
  listeningPort: 47600,
  error: null,
  hasPassword: true,
  fingerprint: 'AA:BB:CC:DD:EE:FF:00:11:22:33',
  clients: [{ id: 'c1', deviceId: 'd1', deviceName: 'Laptop', address: '100.64.0.2', since: 0 }],
  devices: [{ id: 'd1', name: 'Laptop', createdAt: 0, lastSeenAt: 0 }],
  version: '1.2.3',
  pid: 42,
  user: 'dev',
  dataDir: '/home/dev/.config/Atelier',
  startedAt: 0,
  terminals: 2,
  restartPending: false,
};

describe('atelier-server command line', () => {
  it('reads its arguments', () => {
    expect(parseArgs(['config', '--bind', '0.0.0.0', '--port=5000', '--enable'])).toEqual({
      command: 'config',
      args: [],
      flags: { bind: '0.0.0.0', port: '5000', enable: true },
    });
    expect(parseArgs(['revoke', 'abc'])).toEqual({ command: 'revoke', args: ['abc'], flags: {} });
    expect(parseArgs([])).toMatchObject({ command: 'help' });
    expect(parseArgs(['config', '--bind'])).toEqual({ error: '--bind' });
    expect(parseArgs(['status', '--nope'])).toEqual({ error: '--nope' });
    expect(parseArgs(['setup', '--yes=1'])).toEqual({ error: '--yes=1' });
  });

  it('shows the status', async () => {
    const x = io();
    const sent: AdminRequest[] = [];
    const code = await adminCommand({ command: 'status', args: [], flags: {} }, x.io, async (r) => {
      sent.push(r);
      return { ok: true, status };
    });
    expect(code).toBe(0);
    expect(sent).toEqual([{ op: 'status' }]);
    const text = x.out.join('\n');
    expect(text).toContain('Atelier server 1.2.3 · running (pid 42) as dev');
    expect(text).toContain('Remote access: listening on 100.64.0.9:47600');
    expect(text).toContain('Short: AA:BB:CC:DD:EE:FF:00:11');
    expect(text).toMatch(/c1 {2}Laptop {2}100\.64\.0\.2/);
    expect(text).toContain('Terminals running: 2');
  });

  it('says why remote access is off', async () => {
    for (const [s, re] of [
      [{ ...status, listening: false, hasPassword: false }, /no password yet/],
      [{ ...status, listening: false, config: { ...status.config, enabled: false } }, /config --enable/],
      [
        { ...status, listening: false, error: 'EADDRNOTAVAIL' },
        /can't listen on 100\.64\.0\.9:47600 \(EADDRNOTAVAIL\)/,
      ],
    ] as const) {
      const x = io();
      await adminCommand({ command: 'status', args: [], flags: {} }, x.io, async () => ({
        ok: true,
        status: s,
      }));
      expect(x.out.join('\n')).toMatch(re);
    }
  });

  it('exits 3 when the server is not running, 1 when it may not be reached', async () => {
    const x = io('es');
    const code = await adminCommand({ command: 'status', args: [], flags: {} }, x.io, async () => {
      throw new AdminUnreachable('not-running');
    });
    expect(code).toBe(3);
    expect(x.err[0]).toMatch(/no está corriendo/);
    const y = io();
    expect(
      await adminCommand({ command: 'devices', args: [], flags: {} }, y.io, async () => {
        throw new AdminUnreachable('denied');
      }),
    ).toBe(1);
    expect(y.err[0]).toMatch(/Permission denied/);
  });

  it('checks options before asking the server', async () => {
    const asked: AdminRequest[] = [];
    const send = async (r: AdminRequest): Promise<AdminResponse> => (asked.push(r), { ok: true, status });
    const x = io();
    expect(await adminCommand({ command: 'config', args: [], flags: { port: '99999' } }, x.io, send)).toBe(1);
    expect(
      await adminCommand({ command: 'config', args: [], flags: { enable: true, disable: true } }, x.io, send),
    ).toBe(2);
    expect(await adminCommand({ command: 'revoke', args: [], flags: {} }, x.io, send)).toBe(2);
    expect(await adminCommand({ command: 'frobnicate', args: [], flags: {} }, x.io, send)).toBe(2);
    expect(asked).toEqual([]);
    expect(
      await adminCommand(
        { command: 'config', args: [], flags: { bind: '0.0.0.0', port: '5000', enable: true } },
        x.io,
        send,
      ),
    ).toBe(0);
    expect(asked).toEqual([{ op: 'configure', patch: { enabled: true, bind: '0.0.0.0', port: 5000 } }]);
  });

  it("explains the server's refusals", async () => {
    const x = io();
    const code = await adminCommand({ command: 'revoke', args: ['zz'], flags: {} }, x.io, async () => ({
      ok: false,
      error: 'unknown-id',
    }));
    expect(code).toBe(1);
    expect(x.err[0]).toBe('No device or client with id zz.');
  });
});

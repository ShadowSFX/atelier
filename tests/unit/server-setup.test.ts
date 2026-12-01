import { describe, expect, it } from 'vitest';
import {
  addressChoices,
  dropIn,
  dropInUser,
  eligible,
  parsePasswd,
  refusal,
  validAccountName,
  yes,
} from '../../src/server/setup';
import { mergeable, parseEnvDump } from '../../src/server/loginEnv';
import { adminSocketCandidates, adminSocketPath, dataDir, systemLocale } from '../../src/server/paths';

const PASSWD = [
  'root:x:0:0:root:/root:/bin/bash',
  'daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin',
  'relic:x:1000:1000:Relic,,,:/home/relic:/bin/bash',
  'nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin',
  'svc:x:1002:1002::/home/svc:/usr/sbin/nologin',
  'gone:x:1003:1003::/home/gone:/bin/bash',
  'broken line',
].join('\n');

describe('server setup: accounts', () => {
  const accounts = parsePasswd(PASSWD);
  const exists = (p: string) => p !== '/home/gone' && p !== '/nonexistent';

  it('reads getent passwd', () => {
    expect(accounts.map((a) => a.name)).toEqual(['root', 'daemon', 'relic', 'nobody', 'svc', 'gone']);
    expect(accounts[2]).toEqual({
      name: 'relic',
      uid: 1000,
      gid: 1000,
      home: '/home/relic',
      shell: '/bin/bash',
    });
  });

  it('refuses root, system accounts, a missing home and no login shell', () => {
    const why = (n: string) => {
      const a = accounts.find((x) => x.name === n)!;
      return refusal(a, exists(a.home))?.key ?? null;
    };
    expect(why('root')).toBe('server.setup.refusedRoot');
    expect(why('daemon')).toBe('server.setup.refusedSystem');
    expect(why('nobody')).toBe('server.setup.refusedSystem');
    expect(why('gone')).toBe('server.setup.refusedHome');
    expect(why('svc')).toBe('server.setup.refusedShell');
    expect(why('relic')).toBeNull();
    expect(eligible(accounts, exists).map((a) => a.name)).toEqual(['relic']);
  });

  it('takes only names that are safe for useradd and a unit file', () => {
    for (const ok of ['dev', 'ana_2', 'build-bot', '_x']) expect(validAccountName(ok)).toBe(true);
    for (const bad of ['', 'Ana', '1dev', 'a b', 'x;rm', 'a%i', 'a'.repeat(33), '../x'])
      expect(validAccountName(bad)).toBe(false);
  });
});

describe('server setup: addresses and the drop-in', () => {
  it('offers Tailscale first, then the local network, everything, this machine', () => {
    const ifaces = {
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      eth0: [
        { address: '192.168.0.3', family: 'IPv4', internal: false },
        { address: 'fe80::1', family: 'IPv6', internal: false },
      ],
      tailscale0: [{ address: '100.101.102.103', family: 'IPv4', internal: false }],
      wg0: [{ address: '100.64.0.9', family: 'IPv4', internal: false }],
    } as never;
    expect(addressChoices(ifaces).map((c) => `${c.kind} ${c.address}`)).toEqual([
      'tailscale 100.101.102.103',
      'tailscale 100.64.0.9',
      'lan 192.168.0.3',
      'all 0.0.0.0',
      'loopback 127.0.0.1',
    ]);
  });

  it('runs the service as the account, with its lingering runtime folder', () => {
    const text = dropIn('dev', 'devs', 1001);
    expect(text).toContain('\nUser=dev\n');
    expect(text).toContain('\nGroup=devs\n');
    expect(text).toContain('Environment=XDG_RUNTIME_DIR=/run/user/1001');
    expect(text).toContain('Wants=user@1001.service');
    expect(text).toContain('After=user@1001.service');
    expect(dropInUser(text)).toBe('dev');
    expect(dropInUser('[Service]\n')).toBeNull();
  });

  it('reads yes in both languages', () => {
    expect(yes('y')).toBe(true);
    expect(yes(' Sí')).toBe(true);
    expect(yes('')).toBe(false);
    expect(yes('n')).toBe(false);
  });
});

describe('server: login environment and paths', () => {
  it("reads the login shell's environment between its markers", () => {
    const out =
      'motd noise\n__M__PATH=/home/dev/.local/bin:/usr/bin\0HOME=/home/dev\0EMPTY=\0WEIRD KEY=x\0__M__trailing';
    const env = parseEnvDump(out, '__M__')!;
    expect(env.PATH).toBe('/home/dev/.local/bin:/usr/bin');
    expect(env.EMPTY).toBe('');
    expect(parseEnvDump('no markers', '__M__')).toBeNull();
    // The service's own variables stay; PATH and the profile's additions come in.
    const merged = mergeable({ ...env, JOURNAL_STREAM: '9:1', RUNTIME_DIRECTORY: '/x', NVM_DIR: '/n' });
    expect(merged).toMatchObject({ PATH: env.PATH, NVM_DIR: '/n' });
    expect(merged).not.toHaveProperty('HOME');
    expect(merged).not.toHaveProperty('JOURNAL_STREAM');
    expect(merged).not.toHaveProperty('RUNTIME_DIRECTORY');
    expect(merged).not.toHaveProperty('WEIRD KEY');
  });

  it('keeps the data where the desktop app keeps it on Linux, and finds the admin socket', () => {
    expect(dataDir({ ATELIER_USER_DATA: '/tmp/x' })).toBe('/tmp/x');
    expect(dataDir({ XDG_CONFIG_HOME: '/home/dev/.cfg' }).replace(/\\/g, '/')).toBe('/home/dev/.cfg/Atelier');
    expect(adminSocketPath({ RUNTIME_DIRECTORY: '/run/atelier-server' }, 'linux')).toBe(
      '/run/atelier-server/admin.sock',
    );
    expect(adminSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000' }, 'linux')).toBe(
      '/run/user/1000/atelier-server/admin.sock',
    );
    expect(adminSocketCandidates({ XDG_RUNTIME_DIR: '/run/user/1000' }, 'linux')).toEqual([
      '/run/atelier-server/admin.sock',
      '/run/user/1000/atelier-server/admin.sock',
    ]);
    expect(adminSocketCandidates({ ATELIER_ADMIN_SOCKET: '/x.sock' }, 'linux')).toEqual(['/x.sock']);
    expect(systemLocale({ LANG: 'es_MX.UTF-8' })).toBe('es_MX.UTF-8');
    expect(systemLocale({ LC_ALL: 'en_US', LANG: 'es' })).toBe('en_US');
  });
});

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import type { StringKey } from '@shared/i18n';
import { DEFAULT_REMOTE_PORT, MIN_PASSWORD, shortFingerprint } from '@shared/remote';
import { adminRequest, type AdminRequest, type ServerStatus } from './admin';
import {
  call,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_USAGE,
  newPassword,
  question,
  tr,
  type Io,
  type Parsed,
} from './cli';
import { DROP_IN, SERVICE, SERVICE_RUNTIME, UNIT_PATHS } from './paths';

// ───────────── Pure parts ─────────────

export interface Account {
  name: string;
  uid: number;
  gid: number;
  home: string;
  shell: string;
}

/** `getent passwd` lines. */
export function parsePasswd(text: string): Account[] {
  const out: Account[] = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.split(':');
    if (f.length < 7 || !f[0]) continue;
    const uid = Number(f[2]);
    const gid = Number(f[3]);
    if (!Number.isInteger(uid) || !Number.isInteger(gid)) continue;
    out.push({ name: f[0], uid, gid, home: f[5] ?? '', shell: f[6] ?? '' });
  }
  return out;
}

/** What useradd accepts and is safe in a unit file (no spaces, no specifiers). */
export function validAccountName(name: string): boolean {
  return /^[a-z_][a-z0-9_-]{0,31}$/.test(name);
}

/** Why an account can't run Atelier (null: it can): root, a system account, no home, no login shell. */
export function refusal(
  a: Account,
  homeExists: boolean,
): { key: StringKey; args: (string | number)[] } | null {
  if (a.uid === 0) return { key: 'server.setup.refusedRoot', args: [a.name] };
  if (a.uid < 1000 || a.uid === 65534) return { key: 'server.setup.refusedSystem', args: [a.name, a.uid] };
  if (!a.home || !homeExists) return { key: 'server.setup.refusedHome', args: [a.name, a.home || '-'] };
  if (!a.shell || /(nologin|\/false)$/.test(a.shell))
    return { key: 'server.setup.refusedShell', args: [a.name, a.shell || '-'] };
  return null;
}

export function eligible(accounts: Account[], exists: (p: string) => boolean): Account[] {
  return accounts.filter((a) => !refusal(a, exists(a.home)));
}

export interface AddressChoice {
  address: string;
  kind: 'tailscale' | 'lan' | 'all' | 'loopback';
  iface?: string;
}

function tailscale(iface: string, address: string): boolean {
  if (/^tailscale/i.test(iface)) return true;
  const [a, b] = address.split('.').map(Number);
  return a === 100 && b! >= 64 && b! <= 127; // 100.64.0.0/10 (CGNAT, what Tailscale hands out)
}

/** Where the server can listen, the recommended first: Tailscale, the local network, everything, this machine. */
export function addressChoices(ifaces: ReturnType<typeof networkInterfaces>): AddressChoice[] {
  const ts: AddressChoice[] = [];
  const lan: AddressChoice[] = [];
  for (const [iface, list] of Object.entries(ifaces)) {
    for (const i of list ?? []) {
      if (i.family !== 'IPv4' || i.internal) continue;
      (tailscale(iface, i.address) ? ts : lan).push({
        address: i.address,
        kind: tailscale(iface, i.address) ? 'tailscale' : 'lan',
        iface,
      });
    }
  }
  return [...ts, ...lan, { address: '0.0.0.0', kind: 'all' }, { address: '127.0.0.1', kind: 'loopback' }];
}

/**
 * The account the service runs as, and its runtime folder: /run/user/<uid>, which exists from boot because the account
 * lingers (its user manager runs: `systemctl --user` works in its terminals).
 */
export function dropIn(user: string, group: string, uid: number): string {
  return [
    '# Written by "atelier-server setup": the account Atelier runs as.',
    '[Unit]',
    `Wants=user@${uid}.service`,
    `After=user@${uid}.service`,
    '',
    '[Service]',
    `User=${user}`,
    `Group=${group}`,
    `Environment=XDG_RUNTIME_DIR=/run/user/${uid}`,
    '',
  ].join('\n');
}

/** The account a drop-in names. */
export function dropInUser(text: string): string | null {
  return /^User=(.+)$/m.exec(text)?.[1]?.trim() || null;
}

export function yes(answer: string): boolean {
  return /^[ysYS]/.test(answer.trim());
}

// ───────────── Setting the system up (root) ─────────────

function sh(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function accounts(): Account[] {
  return parsePasswd(sh('getent', ['passwd']));
}

const SOCKET = join(SERVICE_RUNTIME, 'admin.sock');

/** An option setup needs and can't ask for (no terminal, or --yes). */
function missing(io: Io, option: string): number {
  io.err(tr(io, 'server.setup.missingOption', option));
  return EXIT_USAGE;
}

async function waitForServer(ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await adminRequest(SOCKET, { op: 'status' }, 3_000);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * `sudo atelier-server setup`: which account runs Atelier (an existing one, or a new one with its own home), the
 * service started at boot as it, where remote access listens and its password. Asks what the flags don't say.
 */
export async function runSetup(p: Parsed, io: Io): Promise<number> {
  if (process.platform !== 'linux' || !existsSync('/run/systemd/system')) {
    io.err(tr(io, 'server.setup.noSystemd'));
    return EXIT_ERROR;
  }
  if (process.getuid?.() !== 0) {
    io.err(tr(io, 'server.setup.needRoot'));
    return EXIT_ERROR;
  }
  if (!UNIT_PATHS.some((u) => existsSync(u))) {
    io.err(tr(io, 'server.setup.noUnit'));
    return EXIT_ERROR;
  }
  const interactive = !!process.stdin.isTTY && !p.flags.yes && !p.flags['password-stdin'];
  // Everything the flags must say is checked before anything changes on the system.
  if (!interactive) {
    if (typeof p.flags.user !== 'string') return missing(io, '--user');
    if (typeof p.flags.bind !== 'string') return missing(io, '--bind');
  }
  if (typeof p.flags.user === 'string' && !validAccountName(p.flags.user)) {
    io.err(tr(io, 'server.setup.badName', p.flags.user));
    return EXIT_ERROR;
  }
  if (typeof p.flags.bind === 'string' && isIP(p.flags.bind) === 0) {
    io.err(tr(io, 'server.err.badBind', p.flags.bind));
    return EXIT_ERROR;
  }
  if (typeof p.flags.port === 'string') {
    const n = Number(p.flags.port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      io.err(tr(io, 'server.err.badPort', p.flags.port));
      return EXIT_ERROR;
    }
  }

  // Account
  let name = typeof p.flags.user === 'string' ? p.flags.user : undefined;
  let create = !!p.flags.create;
  if (!name) {
    if (!interactive) return missing(io, '--user');
    const list = eligible(accounts(), existsSync);
    io.out(tr(io, 'server.setup.accounts'));
    list.forEach((a, i) => io.out(`  ${i + 1}) ${a.name}  (${a.home})`));
    io.out(`  n) ${tr(io, 'server.setup.accountNew')}`);
    for (;;) {
      const a =
        (await question(tr(io, 'server.setup.choice', list.length ? '1' : 'n'))) || (list.length ? '1' : 'n');
      if (a.toLowerCase() === 'n') {
        name = await question(tr(io, 'server.setup.newName'));
        create = true;
        break;
      }
      const picked = list[Number(a) - 1];
      if (picked) {
        name = picked.name;
        break;
      }
    }
  }
  if (!validAccountName(name)) {
    io.err(tr(io, 'server.setup.badName', name));
    return EXIT_ERROR;
  }
  let account = accounts().find((a) => a.name === name);
  if (!account) {
    if (!create) {
      io.err(tr(io, 'server.setup.missing', name));
      return EXIT_ERROR;
    }
    io.out(tr(io, 'server.setup.creating', name));
    // Its own home and its own group; no password (it signs in to nothing but Atelier, which has its own).
    sh('useradd', [
      '--create-home',
      '--user-group',
      '--shell',
      existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh',
      name,
    ]);
    account = accounts().find((a) => a.name === name);
    if (!account) {
      io.err(tr(io, 'server.setup.missing', name));
      return EXIT_ERROR;
    }
  }
  const refused = refusal(account, existsSync(account.home));
  if (refused) {
    io.err(tr(io, refused.key, ...refused.args));
    return EXIT_ERROR;
  }
  const group = sh('id', ['-gn', name]).trim();

  // The service, as that account
  const before = existsSync(DROP_IN) ? readFileSync(DROP_IN, 'utf8') : null;
  const previous = before ? dropInUser(before) : null;
  if (previous && previous !== name) {
    const old = accounts().find((a) => a.name === previous);
    io.out(
      tr(io, 'server.setup.previous', previous, join(old?.home ?? '~' + previous, '.config', 'Atelier')),
    );
  }
  const unit = dropIn(name, group, account.uid);
  // Its runtime folder and user manager from boot, without anyone signing in.
  sh('loginctl', ['enable-linger', name]);
  mkdirSync(dirname(DROP_IN), { recursive: true });
  writeFileSync(DROP_IN, unit, { mode: 0o644 });
  io.out(tr(io, 'server.setup.starting', name));
  sh('systemctl', ['daemon-reload']);
  sh('systemctl', ['enable', SERVICE]);
  // A running server keeps its terminals: it restarts only when the account changes.
  sh('systemctl', [before === unit ? 'start' : 'restart', SERVICE]);
  if (!(await waitForServer(20_000))) {
    io.err(tr(io, 'server.setup.noStart'));
    return EXIT_ERROR;
  }
  const send = (r: AdminRequest) => adminRequest(SOCKET, r);
  const now = await call(io, { op: 'status' }, '', send);
  if (typeof now === 'number') return now;

  // Address and port
  let bind = typeof p.flags.bind === 'string' ? p.flags.bind : undefined;
  const choices = addressChoices(networkInterfaces());
  if (!bind) {
    if (!interactive) return missing(io, '--bind');
    io.out(tr(io, 'server.setup.addresses'));
    choices.forEach((c, i) => {
      const label =
        c.kind === 'tailscale'
          ? tr(io, 'server.setup.addrTailscale', c.address)
          : c.kind === 'lan'
            ? tr(io, 'server.setup.addrLan', c.address, c.iface ?? '')
            : c.kind === 'all'
              ? tr(io, 'server.setup.addrAll')
              : tr(io, 'server.setup.addrLoopback');
      io.out(`  ${i + 1}) ${label}`);
    });
    for (;;) {
      const a = (await question(tr(io, 'server.setup.choice', '1'))) || '1';
      const picked = choices[Number(a) - 1];
      if (picked) {
        bind = picked.address;
        break;
      }
    }
  }
  if (isIP(bind) === 0) {
    io.err(tr(io, 'server.err.badBind', bind));
    return EXIT_ERROR;
  }
  let port = now.config.port || DEFAULT_REMOTE_PORT;
  const given =
    typeof p.flags.port === 'string'
      ? p.flags.port
      : interactive
        ? await question(tr(io, 'server.setup.port', port))
        : '';
  if (given) {
    const n = Number(given);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      io.err(tr(io, 'server.err.badPort', given));
      return EXIT_ERROR;
    }
    port = n;
  }

  // Password: asked when there is none (or when asked to change it)
  const wantNew =
    !!p.flags['password-stdin'] ||
    !now.hasPassword ||
    (interactive && yes(await question(tr(io, 'server.setup.keepPassword'))));
  if (wantNew) {
    if (!p.flags['password-stdin'] && !interactive) return missing(io, '--password-stdin');
    const pw = await newPassword(io, !!p.flags['password-stdin']);
    if (pw === null || [...pw].length < MIN_PASSWORD) return EXIT_ERROR;
    const set = await call(io, { op: 'set-password', password: pw }, '', send);
    if (typeof set === 'number') return set;
  }
  const configured = await call(io, { op: 'configure', patch: { enabled: true, bind, port } }, bind, send);
  if (typeof configured === 'number') return configured;

  // Firewall
  try {
    if (/Status: active/.test(sh('ufw', ['status']))) {
      const open =
        !!p.flags['open-firewall'] ||
        (interactive && yes(await question(tr(io, 'server.setup.firewall', port))));
      if (open) {
        sh('ufw', ['allow', `${port}/tcp`]);
        io.out(tr(io, 'server.setup.firewallDone', port));
      }
    }
  } catch {
    /* no ufw */
  }

  // What to do next
  await new Promise((r) => setTimeout(r, 500));
  const s = (await call(io, { op: 'status' }, '', send)) as ServerStatus | number;
  if (typeof s === 'number') return s;
  io.out('');
  io.out(tr(io, 'server.setup.done', name));
  if (!s.listening) io.out(tr(io, 'server.status.error', `${bind}:${port}`, s.error ?? '?'));
  const shown = bind === '0.0.0.0' ? (choices.find((c) => c.kind !== 'all')?.address ?? bind) : bind;
  io.out(tr(io, 'server.setup.connect', `${shown}:${port}`));
  if (s.fingerprint) io.out(tr(io, 'server.setup.compare', shortFingerprint(s.fingerprint)));
  io.out(tr(io, 'server.setup.claude', name));
  return EXIT_OK;
}

import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolveLang, translate, type Lang, type StringKey } from '@shared/i18n';
import { MIN_PASSWORD, shortFingerprint } from '@shared/remote';
import {
  adminRequest,
  AdminUnreachable,
  type AdminRequest,
  type AdminResponse,
  type ServerStatus,
} from './admin';
import { adminSocketCandidates, systemLocale } from './paths';

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_NOT_RUNNING = 3;

export interface Io {
  out(s: string): void;
  err(s: string): void;
  lang: Lang;
}

export function defaultIo(): Io {
  return {
    out: (s) => void process.stdout.write(s + '\n'),
    err: (s) => void process.stderr.write(s + '\n'),
    lang: resolveLang('system', systemLocale()),
  };
}

export function tr(io: Io, key: StringKey, ...args: (string | number)[]): string {
  return translate(io.lang, key, ...args);
}

export interface Parsed {
  command: string;
  args: string[];
  flags: Record<string, string | true>;
}

/** Options that take a value (`--port 47600` or `--port=47600`). */
const VALUED = new Set(['user', 'bind', 'port']);
const SWITCHES = new Set(['create', 'password-stdin', 'open-firewall', 'yes', 'enable', 'disable', 'json']);

/** An error: an option that isn't one, or one missing its value. */
export function parseArgs(argv: string[]): Parsed | { error: string } {
  const [command = 'help', ...rest] = argv;
  const args: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith('--')) {
      args.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    const inline = eq < 0 ? undefined : a.slice(eq + 1);
    if (VALUED.has(name)) {
      const v = inline ?? rest[++i];
      if (v === undefined || v === '') return { error: a };
      flags[name] = v;
    } else if (SWITCHES.has(name) && inline === undefined) flags[name] = true;
    else return { error: a };
  }
  return { command, args, flags };
}

/** The running server's socket answers (the service's, then one started by hand). */
export async function ask(req: AdminRequest): Promise<AdminResponse> {
  let last: unknown = new AdminUnreachable('not-running');
  for (const path of adminSocketCandidates()) {
    try {
      return await adminRequest(path, req);
    } catch (err) {
      last = err;
      if (err instanceof AdminUnreachable && err.reason === 'not-running') continue;
      throw err;
    }
  }
  throw last;
}

function when(ms: number, lang: Lang): string {
  return new Date(ms).toLocaleString(lang === 'es' ? 'es' : 'en');
}

export function formatStatus(s: ServerStatus, io: Io): string[] {
  const lines = [
    tr(io, 'server.status.title', s.version, s.pid, s.user),
    tr(io, 'server.status.data', s.dataDir),
  ];
  const at = `${s.config.bind}:${s.listeningPort ?? s.config.port}`;
  if (s.listening) lines.push(tr(io, 'server.status.listening', at));
  else if (!s.hasPassword) lines.push(tr(io, 'server.status.noPassword'));
  else if (!s.config.enabled) lines.push(tr(io, 'server.status.disabled'));
  else lines.push(tr(io, 'server.status.error', at, s.error ?? '?'));
  if (s.fingerprint) {
    lines.push(tr(io, 'server.status.fingerprint', s.fingerprint));
    lines.push(tr(io, 'server.status.short', shortFingerprint(s.fingerprint)));
  }
  lines.push(tr(io, 'server.status.clients', s.clients.length));
  if (!s.clients.length) lines.push(tr(io, 'server.status.none'));
  for (const c of s.clients)
    lines.push(`  ${c.id}  ${c.deviceName}  ${c.address}  ${when(c.since, io.lang)}`);
  lines.push(...formatDevices(s, io));
  lines.push(tr(io, 'server.status.terminals', s.terminals));
  if (s.restartPending) lines.push(tr(io, 'server.status.restartPending'));
  return lines;
}

export function formatDevices(s: ServerStatus, io: Io): string[] {
  const lines = [tr(io, 'server.status.devices', s.devices.length)];
  if (!s.devices.length) lines.push(tr(io, 'server.status.none'));
  for (const d of s.devices) lines.push(`  ${d.id}  ${d.name}  ${when(d.lastSeenAt, io.lang)}`);
  return lines;
}

const ENTER = new Set(['\r', '\n']);
const CTRL_C = '\x03';
const BACKSPACE = new Set(['\x7f', '\b']);

/** A line typed with no echo (a password). Null: no terminal to type it in. */
export function readHidden(prompt: string): Promise<string | null> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return Promise.resolve(null);
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (v: string | null) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stdout.write('\n');
      resolve(v);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ENTER.has(ch)) return done(value);
        if (ch === CTRL_C) {
          done(null);
          process.exit(130);
        }
        if (BACKSPACE.has(ch)) value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/** A visible answer. */
export function question(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(prompt, (a) => {
      rl.close();
      resolve(a.trim());
    }),
  );
}

/** The first line of stdin (`--password-stdin`). */
export function stdinLine(): string {
  return readFileSync(0, 'utf8').split(/\r?\n/)[0] ?? '';
}

/** A new password: from stdin, or typed twice. Null: given up (the reason was printed). */
export async function newPassword(io: Io, fromStdin: boolean): Promise<string | null> {
  if (fromStdin) {
    const pw = stdinLine();
    if ([...pw].length < MIN_PASSWORD) {
      io.err(tr(io, 'server.password.short', MIN_PASSWORD));
      return null;
    }
    return pw;
  }
  for (;;) {
    const a = await readHidden(tr(io, 'server.password.prompt', MIN_PASSWORD));
    if (a === null) {
      io.err(tr(io, 'server.password.noTty'));
      return null;
    }
    if ([...a].length < MIN_PASSWORD) {
      io.err(tr(io, 'server.password.short', MIN_PASSWORD));
      continue;
    }
    const b = await readHidden(tr(io, 'server.password.again'));
    if (a === b) return a;
    io.err(tr(io, 'server.password.mismatch'));
  }
}

export function explainError(io: Io, r: Extract<AdminResponse, { ok: false }>, subject = ''): string {
  switch (r.error) {
    case 'password-short':
      return tr(io, 'server.password.short', MIN_PASSWORD);
    case 'bad-bind':
      return tr(io, 'server.err.badBind', subject);
    case 'bad-port':
      return tr(io, 'server.err.badPort', subject);
    case 'unknown-id':
      return tr(io, 'server.err.unknownId', subject);
    default:
      return tr(io, 'server.err.failed');
  }
}

/** One request to the running server; a number: the exit code (what went wrong was printed). */
export async function call(
  io: Io,
  req: AdminRequest,
  subject = '',
  send: (r: AdminRequest) => Promise<AdminResponse> = ask,
): Promise<ServerStatus | number> {
  let r: AdminResponse;
  try {
    r = await send(req);
  } catch (err) {
    if (err instanceof AdminUnreachable) {
      io.err(tr(io, err.reason === 'denied' ? 'server.denied' : 'server.notRunning'));
      return err.reason === 'denied' ? EXIT_ERROR : EXIT_NOT_RUNNING;
    }
    io.err(tr(io, 'server.err.failed'));
    return EXIT_ERROR;
  }
  if (!r.ok) {
    io.err(explainError(io, r, subject));
    return EXIT_ERROR;
  }
  return r.status;
}

/** Commands that talk to the running server. Returns the exit code. */
export async function adminCommand(
  p: Parsed,
  io: Io,
  send: (r: AdminRequest) => Promise<AdminResponse> = ask,
): Promise<number> {
  const run = (req: AdminRequest, subject = '') => call(io, req, subject, send);
  switch (p.command) {
    case 'status': {
      const s = await run({ op: 'status' });
      if (typeof s === 'number') return s;
      if (p.flags.json) io.out(JSON.stringify(s, null, 2));
      else formatStatus(s, io).forEach((l) => io.out(l));
      return EXIT_OK;
    }
    case 'devices': {
      const s = await run({ op: 'status' });
      if (typeof s === 'number') return s;
      formatDevices(s, io).forEach((l) => io.out(l));
      return EXIT_OK;
    }
    case 'password': {
      const pw = await newPassword(io, !!p.flags['password-stdin']);
      if (pw === null) return EXIT_ERROR;
      const s = await run({ op: 'set-password', password: pw });
      if (typeof s === 'number') return s;
      io.out(tr(io, 'server.password.set'));
      return EXIT_OK;
    }
    case 'config': {
      const patch: { enabled?: boolean; bind?: string; port?: number } = {};
      if (p.flags.enable && p.flags.disable) return usage(io, '--enable --disable');
      if (p.flags.enable) patch.enabled = true;
      if (p.flags.disable) patch.enabled = false;
      if (typeof p.flags.bind === 'string') patch.bind = p.flags.bind;
      if (typeof p.flags.port === 'string') {
        const n = Number(p.flags.port);
        if (!Number.isInteger(n) || n < 1 || n > 65535) {
          io.err(tr(io, 'server.err.badPort', p.flags.port));
          return EXIT_ERROR;
        }
        patch.port = n;
      }
      const change = Object.keys(patch).length > 0;
      const s = await run(change ? { op: 'configure', patch } : { op: 'status' }, String(p.flags.bind ?? ''));
      if (typeof s === 'number') return s;
      if (change) io.out(tr(io, 'server.saved'));
      formatStatus(s, io)
        .slice(0, 5)
        .forEach((l) => io.out(l));
      return EXIT_OK;
    }
    case 'revoke':
    case 'kick': {
      const id = p.args[0];
      if (!id) return usage(io, p.command);
      const s = await run({ op: p.command, id }, id);
      if (typeof s === 'number') return s;
      io.out(tr(io, p.command === 'revoke' ? 'server.revoked' : 'server.kicked', id));
      return EXIT_OK;
    }
    case 'restart-when-idle': {
      const s = await run({ op: 'restart-when-idle' });
      if (typeof s === 'number') return s;
      io.out(tr(io, 'server.restartQueued'));
      return EXIT_OK;
    }
    default:
      return usage(io, p.command);
  }
}

export function usage(io: Io, what: string): number {
  io.err(tr(io, 'server.usage', what));
  return EXIT_USAGE;
}

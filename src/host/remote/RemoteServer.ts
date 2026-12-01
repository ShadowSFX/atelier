import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { HOST_INVOKE, type AttachRequest, type HostInvoke, type PtyFrame } from '@shared/ipc';
import {
  DEFAULT_REMOTE_PORT,
  MIN_PROTOCOL,
  PROTOCOL,
  REMOTE_MAX_MESSAGE,
  type ClientMessage,
  type HostInfo,
  type RemoteAdminStatus,
  type ServerMessage,
} from '@shared/remote';
import type { HostCore } from '../HostCore';
import { log } from '../log';
import { JsonStore } from '../store/JsonStore';
import {
  AttemptLimiter,
  checkDevice,
  hashPassword,
  newDevice,
  validPassword,
  verifyPassword,
  type AuthState,
  type Device,
} from './auth';
import { ensureCert, type HostCert } from './cert';

const Config = z.object({
  enabled: z.boolean().catch(false),
  /** Address to listen on: loopback (with a tunnel such as tailscale serve), every interface, or one of them. */
  bind: z.string().catch('127.0.0.1'),
  /** 0: any free port (checks only). */
  port: z.number().int().min(0).max(65535).catch(DEFAULT_REMOTE_PORT),
});
export type RemoteConfig = z.infer<typeof Config>;

export interface RemoteClientInfo {
  id: string;
  deviceId: string;
  deviceName: string;
  address: string;
  since: number;
}

/** What the settings page shows (listening: enabled, a password set, and the port could be opened). */
export type RemoteStatus = RemoteAdminStatus;

interface Client extends RemoteClientInfo {
  ws: WebSocket;
  dispose: () => void;
}

/** Messages a connection may send before it has signed in, and how long it has to. */
const HELLO_TIMEOUT_MS = 5_000;
const PING_MS = 15_000;
/** Calls in flight per connection (a client can't queue unbounded work). */
const MAX_INFLIGHT = 64;

/**
 * Remote access to this host: an HTTPS server with a WebSocket endpoint. A client signs in with the password (it
 * gets a device token) or its device token, then is one more view of the host: it may call the host channels
 * (HostInvoke: what a window may call), gets the host's events and its terminals' frames. Nothing else is reachable:
 * remote access itself (password, devices, enabling) is managed only from this computer.
 */
export class RemoteServer {
  private readonly config: JsonStore<RemoteConfig>;
  private readonly auth: JsonStore<AuthState>;
  private readonly devices: JsonStore<Device[]>;
  private readonly limiter: AttemptLimiter;
  private readonly clients = new Map<string, Client>();
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private cert: HostCert | null = null;
  private error: string | null = null;
  private pinger: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;

  constructor(
    private readonly deps: {
      host: HostCore;
      dir: string;
      hostInfo: () => HostInfo;
      /** Status changed (clients, devices, listening): the settings page shows it. */
      changed: () => void;
      now?: () => number;
      /** While it can't listen (its address isn't up yet, the port is taken), try again this often. */
      retryMs?: number;
    },
  ) {
    const now = deps.now ?? Date.now;
    this.limiter = new AttemptLimiter(now);
    this.config = new JsonStore<RemoteConfig>(join(deps.dir, 'config.json'), (raw) =>
      Config.parse(raw ?? {}),
    );
    this.auth = new JsonStore<AuthState>(join(deps.dir, 'auth.json'), (raw) => {
      const r = (raw ?? {}) as Partial<AuthState>;
      return { password: r.password ?? null, epoch: Number(r.epoch) || 0 };
    });
    this.devices = new JsonStore<Device[]>(join(deps.dir, 'devices.json'), (raw) =>
      Array.isArray(raw) ? (raw as Device[]).filter((d) => d && typeof d.id === 'string') : [],
    );
  }

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ───────────── Administration (this computer only) ─────────────

  status(): RemoteStatus {
    return {
      config: this.config.get(),
      listening: !!this.server?.listening,
      listeningPort: this.server?.listening ? this.port() : null,
      error: this.error,
      hasPassword: !!this.auth.get().password,
      fingerprint: this.cert?.fingerprint ?? null,
      clients: [...this.clients.values()].map(({ id, deviceId, deviceName, address, since }) => ({
        id,
        deviceId,
        deviceName,
        address,
        since,
      })),
      devices: this.devices
        .get()
        .map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, createdAt, lastSeenAt })),
    };
  }

  async configure(patch: Partial<RemoteConfig>): Promise<RemoteStatus> {
    const next = Config.parse({ ...this.config.get(), ...patch });
    this.config.set(next);
    this.config.flushPending();
    await this.restart();
    return this.status();
  }

  /** A new password: every device signs in again (their tokens are from before). */
  async setPassword(password: string): Promise<RemoteStatus> {
    if (!validPassword(password)) throw new Error('password too short');
    const { epoch } = this.auth.get();
    this.auth.set({ password: hashPassword(password), epoch: epoch + 1 });
    this.auth.flushPending();
    this.devices.set([]);
    this.devices.flushPending();
    for (const c of [...this.clients.values()]) this.drop(c, 4001, 'password changed');
    await this.restart();
    return this.status();
  }

  revoke(deviceId: string): RemoteStatus {
    this.devices.set(this.devices.get().filter((d) => d.id !== deviceId));
    this.devices.flushPending();
    for (const c of [...this.clients.values()]) if (c.deviceId === deviceId) this.drop(c, 4003, 'revoked');
    this.deps.changed();
    return this.status();
  }

  kick(clientId: string): RemoteStatus {
    const c = this.clients.get(clientId);
    if (c) this.drop(c, 4004, 'disconnected by the host');
    return this.status();
  }

  // ───────────── Listening ─────────────

  async start(): Promise<void> {
    await this.restart();
  }

  private async restart(): Promise<void> {
    this.close();
    const cfg = this.config.get();
    this.error = null;
    if (!cfg.enabled || !this.auth.get().password) {
      this.deps.changed();
      return;
    }
    try {
      this.cert ??= await ensureCert(this.deps.dir);
      const server = createServer(
        { cert: this.cert.cert, key: this.cert.key, minVersion: 'TLSv1.2' },
        (_req, res) => {
          res
            .writeHead(426, { 'content-type': 'text/plain' })
            .end('Atelier remote access: use Atelier to connect.\n');
        },
      );
      const wss = new WebSocketServer({ server, maxPayload: REMOTE_MAX_MESSAGE, perMessageDeflate: false });
      wss.on('connection', (ws, req) => this.accept(ws, req.socket.remoteAddress ?? '?'));
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(cfg.port, cfg.bind, () => {
          server.off('error', reject);
          resolve();
        });
      });
      server.on('error', (err) => log.warn('remote access server', err));
      this.server = server;
      this.wss = wss;
      this.pinger = setInterval(() => this.ping(), PING_MS);
      this.pinger.unref?.();
      log.info(`remote access listening on ${cfg.bind}:${this.port()}`);
      // Packaged and end-to-end checks read where it listens (a throwaway profile only).
      if (process.env.ATELIER_USER_DATA)
        writeFileSync(
          join(this.deps.dir, 'listening.json'),
          JSON.stringify({ port: this.port(), fingerprint: this.cert.fingerprint }),
        );
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      log.warn('remote access could not listen', err);
      this.close();
      if (this.deps.retryMs) {
        this.retry = setTimeout(() => void this.restart(), this.deps.retryMs);
        this.retry.unref?.();
      }
    }
    this.deps.changed();
  }

  /** The port it listens on (the configured one, or the one picked for port 0). */
  port(): number {
    const a = this.server?.address();
    return a && typeof a === 'object' ? a.port : this.config.get().port;
  }

  private close(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    if (this.pinger) clearInterval(this.pinger);
    this.pinger = null;
    for (const c of [...this.clients.values()]) this.drop(c, 1001, 'host stopped');
    this.wss?.close();
    this.server?.close();
    this.wss = null;
    this.server = null;
  }

  stop(): void {
    this.close();
    this.config.flushPending();
    this.devices.flushPending();
  }

  private ping(): void {
    for (const c of this.clients.values()) {
      const ws = c.ws as WebSocket & { alive?: boolean };
      if (ws.alive === false) {
        this.drop(c, 1001, 'no answer');
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
  }

  // ───────────── Connections ─────────────

  private accept(ws: WebSocket, address: string): void {
    const timer = setTimeout(() => ws.close(4000, 'no hello'), HELLO_TIMEOUT_MS);
    const send = (m: ServerMessage) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
    ws.once('message', (raw) => {
      clearTimeout(timer);
      let hello: ClientMessage;
      try {
        hello = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        return ws.close(4000, 'bad hello');
      }
      if (hello?.t !== 'hello') return ws.close(4000, 'bad hello');
      if (typeof hello.protocol !== 'number' || hello.protocol < MIN_PROTOCOL) {
        send({ t: 'denied', reason: 'protocol', protocol: PROTOCOL });
        return ws.close(4002, 'protocol');
      }
      const wait = this.limiter.wait();
      if (wait > 0) {
        send({ t: 'denied', reason: 'locked', retryAfterMs: wait });
        return ws.close(4005, 'locked');
      }
      const { password, epoch } = this.auth.get();
      if (!password) {
        send({ t: 'denied', reason: 'disabled' });
        return ws.close(4006, 'disabled');
      }
      let device: Device | null = null;
      let issued: { id: string; token: string } | undefined;
      if (hello.auth?.kind === 'device') {
        device = checkDevice(this.devices.get(), hello.auth.id, hello.auth.token, epoch);
        if (!device) {
          this.limiter.failed();
          send({ t: 'denied', reason: 'device' });
          return ws.close(4003, 'device');
        }
      } else if (hello.auth?.kind === 'password' && verifyPassword(hello.auth.password, password)) {
        const made = newDevice(String(hello.deviceName ?? ''), epoch, this.now);
        device = made.device;
        issued = { id: made.device.id, token: made.token };
        this.devices.set([...this.devices.get(), device]);
      } else {
        this.limiter.failed();
        log.warn('remote access: wrong password from', address);
        send({ t: 'denied', reason: 'password' });
        return ws.close(4001, 'password');
      }
      this.limiter.succeeded();
      this.devices.set(
        this.devices.get().map((d) => (d.id === device!.id ? { ...d, lastSeenAt: this.now } : d)),
      );
      send({
        t: 'welcome',
        protocol: PROTOCOL,
        host: this.deps.hostInfo(),
        ...(issued ? { device: issued } : {}),
      });
      this.connected(ws, device, address);
    });
  }

  private connected(ws: WebSocket, device: Device, address: string): void {
    const id = randomBytes(6).toString('base64url');
    const viewId = `remote:${id}`;
    const send = (m: ServerMessage) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
    };
    // The terminals' frames, as for a window's MessagePort.
    let onPty: ((e: { data: unknown }) => void) | null = null;
    const removeView = this.deps.host.terminals.addView(viewId, {
      postMessage: (f) => send({ t: 'pty', f: f as PtyFrame }),
      on: (_e, l) => (onPty = l),
      start: () => undefined,
      close: () => undefined,
    });
    const unsubscribe = this.deps.host.subscribe((channel, ...args) => send({ t: 'event', channel, args }));
    let inflight = 0;
    const client: Client = {
      id,
      deviceId: device.id,
      deviceName: device.name,
      address,
      since: this.now,
      ws,
      dispose: () => {
        removeView();
        unsubscribe();
      },
    };
    this.clients.set(id, client);
    log.info(`remote access: ${device.name} connected from ${address}`);
    this.deps.changed();
    (ws as WebSocket & { alive?: boolean }).alive = true;
    ws.on('pong', () => ((ws as WebSocket & { alive?: boolean }).alive = true));
    ws.on('message', (raw) => {
      let m: ClientMessage;
      try {
        m = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        return;
      }
      if (m?.t === 'pty' && m.f && typeof m.f === 'object') return onPty?.({ data: m.f });
      if (m?.t !== 'call' || typeof m.id !== 'number') return;
      if (inflight >= MAX_INFLIGHT) return send({ t: 'result', id: m.id, ok: false, error: 'busy' });
      inflight++;
      void this.call(viewId, m.channel, Array.isArray(m.args) ? m.args : [])
        .then(
          (value) => send({ t: 'result', id: m.id, ok: true, value: value ?? null }),
          (err: unknown) =>
            send({
              t: 'result',
              id: m.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
        )
        .finally(() => inflight--);
    });
    ws.on('close', () => {
      if (this.clients.get(id) !== client) return;
      this.clients.delete(id);
      client.dispose();
      log.info(`remote access: ${device.name} disconnected`);
      this.deps.changed();
    });
    ws.on('error', () => ws.terminate());
  }

  /** A host channel, as the window would call it; nothing outside HostInvoke is reachable. */
  private async call(viewId: string, channel: unknown, args: unknown[]): Promise<unknown> {
    if (typeof channel !== 'string' || !Object.prototype.hasOwnProperty.call(HOST_INVOKE, channel))
      throw new Error('unknown channel');
    if (args.length > 8) throw new Error('too many arguments');
    // A remote view's terminals are its own: attaching goes to the hub with its view id.
    if (channel === 'term:attach') return this.deps.host.terminals.attach(args[0] as AttachRequest, viewId);
    if (channel === 'browser:open') return this.deps.host.browser.open(String(args[0]), viewId);
    if (channel === 'browser:close-view') return this.deps.host.browser.closeView(String(args[0]), viewId);
    const fn = this.deps.host.handlers[channel as keyof HostInvoke] as (...a: unknown[]) => unknown;
    return fn(...args);
  }

  private drop(c: Client, code: number, reason: string): void {
    this.clients.delete(c.id);
    c.dispose();
    try {
      c.ws.close(code, reason);
    } catch {
      c.ws.terminate();
    }
    this.deps.changed();
  }

  /** For checks: the remote-access folder's listening file. */
  static listening(dir: string): { port: number; fingerprint: string } | null {
    try {
      return JSON.parse(readFileSync(join(dir, 'listening.json'), 'utf8')) as {
        port: number;
        fingerprint: string;
      };
    } catch {
      return null;
    }
  }
}

import { hostname } from 'node:os';
import type { PtyFrame } from '@shared/ipc';
import {
  parseAddress,
  type ConnectAnswer,
  type ConnectionState,
  type ConnectRequest,
  type HostInfo,
  type RemoteAuth,
} from '@shared/remote';
import { log } from '../log';
import { viewOf, type SavedHost, type SavedHosts } from './hosts';
import { RemoteHostClient } from './RemoteHostClient';

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

/**
 * The connection to another Atelier host: connecting (pinning its certificate, signing in), keeping it (reconnecting
 * with the device token when the link drops) and leaving it. Each change of host reloads the window: it attaches to
 * the new host's workspace and terminals from scratch, so nothing of the other host lingers.
 */
export class RemoteConnection {
  private client: RemoteHostClient | null = null;
  private saved: SavedHost | null = null;
  private info: HostInfo | null = null;
  private current: ConnectionState = { state: 'local' };
  private retry: NodeJS.Timeout | null = null;
  private attempt = 0;

  constructor(
    private readonly deps: {
      hosts: SavedHosts;
      appVersion: string;
      /** The window must show another host now (reload it). */
      switched: () => void;
      stateChanged: (s: ConnectionState) => void;
      event: (channel: string, args: unknown[]) => void;
      pty: (f: PtyFrame) => void;
    },
  ) {}

  state(): ConnectionState {
    return this.current;
  }

  remote(): RemoteHostClient | null {
    return this.current.state === 'connected' ? this.client : null;
  }

  hostInfo(): HostInfo | null {
    return this.current.state === 'connected' ? this.info : null;
  }

  private set(s: ConnectionState): void {
    this.current = s;
    this.deps.stateChanged(s);
  }

  async connect(req: ConnectRequest): Promise<ConnectAnswer> {
    const target = parseAddress(String(req.address ?? ''));
    if (!target) return { ok: false, reason: 'address' };
    const saved = this.deps.hosts.find(target.host, target.port);
    const fingerprint = req.trust ?? saved?.fingerprint ?? null;
    let auth: RemoteAuth | null = null;
    if (req.password) auth = { kind: 'password', password: req.password };
    else if (saved) {
      const t = this.deps.hosts.token(saved);
      if (t) auth = { kind: 'device', ...t };
    }
    // Unknown certificate: learn it first (nothing is sent); the password is asked once it is trusted.
    if (!auth && fingerprint) return { ok: false, reason: 'need-password' };
    const r = await RemoteHostClient.connect(
      { ...target, fingerprint },
      auth ?? { kind: 'password', password: '' },
      hostname(),
      this.deps.appVersion,
    );
    const address = viewOf({ ...(saved ?? ({} as SavedHost)), host: target.host, port: target.port }).address;
    if (!r.ok) {
      if (r.reason === 'fingerprint' || r.reason === 'mismatch')
        return { ok: false, reason: r.reason, fingerprint: r.fingerprint, address };
      if (r.reason === 'device' && saved) {
        this.deps.hosts.dropToken(saved.id);
        return { ok: false, reason: 'need-password' };
      }
      return r;
    }
    const entry = this.deps.hosts.save({
      name: r.host.name,
      host: target.host,
      port: target.port,
      fingerprint: r.fingerprint,
      ...(r.device ? { device: r.device } : {}),
    });
    this.adopt(r.client, entry, r.host);
    this.deps.switched();
    return { ok: true };
  }

  private adopt(client: RemoteHostClient, saved: SavedHost, info: HostInfo): void {
    this.dispose();
    this.client = client;
    this.saved = saved;
    this.info = info;
    this.attempt = 0;
    client.on('event', (channel, args) => this.client === client && this.deps.event(channel, args));
    client.on('pty', (f) => this.client === client && this.deps.pty(f));
    client.on('closed', (code) => this.client === client && this.lost(code));
    this.set({ state: 'connected', host: viewOf(saved), info });
  }

  /** The link dropped: try again with the device token, unless the host refused this device. */
  private lost(code: number): void {
    const saved = this.saved;
    this.client = null;
    if (!saved) return this.set({ state: 'local' });
    if (code === 4001 || code === 4003) {
      this.deps.hosts.dropToken(saved.id);
      return this.set({
        state: 'failed',
        host: viewOf(saved),
        reason: code === 4001 ? 'password' : 'device',
      });
    }
    // The host disconnected this computer on purpose: it stays out until the user connects again (the token stays).
    if (code === 4004) return this.set({ state: 'failed', host: viewOf(saved), reason: 'kicked' });
    log.info('remote host connection lost', code);
    this.scheduleRetry(saved);
  }

  private scheduleRetry(saved: SavedHost): void {
    this.set({ state: 'reconnecting', host: viewOf(saved), attempt: this.attempt + 1 });
    const wait = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!;
    this.attempt++;
    this.retry = setTimeout(() => void this.reconnect(saved), wait);
  }

  private async reconnect(saved: SavedHost): Promise<void> {
    this.retry = null;
    const token = this.deps.hosts.token(saved);
    if (!token) return this.set({ state: 'failed', host: viewOf(saved), reason: 'device' });
    const r = await RemoteHostClient.connect(
      { host: saved.host, port: saved.port, fingerprint: saved.fingerprint },
      { kind: 'device', ...token },
      hostname(),
      this.deps.appVersion,
    );
    if (this.saved !== saved || this.current.state === 'local') {
      if (r.ok) r.client.close();
      return;
    }
    if (!r.ok) {
      if (r.reason === 'device' || r.reason === 'mismatch') {
        this.deps.hosts.dropToken(saved.id);
        return this.set({ state: 'failed', host: viewOf(saved), reason: 'device' });
      }
      return this.scheduleRetry(saved);
    }
    this.adopt(
      r.client,
      this.deps.hosts.save({
        name: r.host.name,
        host: saved.host,
        port: saved.port,
        fingerprint: r.fingerprint,
      }),
      r.host,
    );
    // A new connection is a new view of the host: the window attaches again.
    this.deps.switched();
  }

  /** Back to this computer's host. */
  disconnect(): void {
    const wasRemote = this.current.state !== 'local';
    this.dispose();
    this.saved = null;
    this.set({ state: 'local' });
    if (wasRemote) this.deps.switched();
  }

  private dispose(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const c = this.client;
    this.client = null;
    c?.close();
  }
}

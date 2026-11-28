import { EventEmitter } from 'node:events';
import type { TLSSocket } from 'node:tls';
import WebSocket from 'ws';
import type { PtyFrame } from '@shared/ipc';
import {
  PROTOCOL,
  REMOTE_MAX_MESSAGE,
  type ClientMessage,
  type DenyReason,
  type HostInfo,
  type RemoteAuth,
  type ServerMessage,
} from '@shared/remote';

export interface RemoteTarget {
  host: string;
  port: number;
  /** The certificate fingerprint this client trusts (pinned the first time); null: not known yet. */
  fingerprint: string | null;
}

export type ConnectFailure =
  | { ok: false; reason: DenyReason; retryAfterMs?: number }
  /** Nothing pinned yet: the user compares this fingerprint with the one the host shows, then connects again. */
  | { ok: false; reason: 'fingerprint'; fingerprint: string }
  /** The host's certificate is not the pinned one (another machine, or someone in between). */
  | { ok: false; reason: 'mismatch'; fingerprint: string }
  | { ok: false; reason: 'unreachable'; message: string };

export type ConnectResult =
  | {
      ok: true;
      client: RemoteHostClient;
      host: HostInfo;
      fingerprint: string;
      device?: { id: string; token: string };
    }
  | ConnectFailure;

const CALL_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * This computer's connection to another Atelier host: calls its host channels, gets its events and terminal
 * frames. The certificate is checked against the pinned fingerprint before anything (the password) is sent.
 */
export class RemoteHostClient extends EventEmitter<{
  event: [channel: string, args: unknown[]];
  pty: [frame: PtyFrame];
  closed: [code: number, reason: string];
}> {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }
  >();

  private constructor(private readonly ws: WebSocket) {
    super();
    ws.on('message', (raw) => {
      let m: ServerMessage;
      try {
        m = JSON.parse(String(raw)) as ServerMessage;
      } catch {
        return;
      }
      if (m.t === 'pty') this.emit('pty', m.f);
      else if (m.t === 'event') this.emit('event', m.channel, m.args);
      else if (m.t === 'result') {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.ok) p.resolve(m.value);
        else p.reject(new Error(m.error));
      }
    });
    ws.on('close', (code, reason) => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('disconnected'));
      }
      this.pending.clear();
      this.emit('closed', code, String(reason));
    });
    ws.on('error', () => undefined);
  }

  static connect(
    target: RemoteTarget,
    auth: RemoteAuth,
    deviceName: string,
    appVersion: string,
  ): Promise<ConnectResult> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (r: ConnectResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const host = target.host.includes(':') ? `[${target.host}]` : target.host;
      // The certificate is self-signed: it is trusted by its pinned fingerprint, checked on upgrade below.
      const ws = new WebSocket(`wss://${host}:${target.port}/`, {
        rejectUnauthorized: false,
        maxPayload: REMOTE_MAX_MESSAGE,
        perMessageDeflate: false,
        handshakeTimeout: CONNECT_TIMEOUT_MS,
      });
      const timer = setTimeout(() => {
        ws.terminate();
        done({ ok: false, reason: 'unreachable', message: 'timeout' });
      }, CONNECT_TIMEOUT_MS + 2_000);
      let fingerprint = '';
      ws.on('upgrade', (res) => {
        fingerprint = (res.socket as TLSSocket).getPeerCertificate()?.fingerprint256 ?? '';
      });
      ws.on('open', () => {
        if (!fingerprint || target.fingerprint === null) {
          ws.close(1000);
          return done({ ok: false, reason: 'fingerprint', fingerprint });
        }
        if (fingerprint.toUpperCase() !== target.fingerprint.toUpperCase()) {
          ws.terminate();
          return done({ ok: false, reason: 'mismatch', fingerprint });
        }
        const hello: ClientMessage = { t: 'hello', protocol: PROTOCOL, app: appVersion, deviceName, auth };
        ws.send(JSON.stringify(hello));
        ws.once('message', (raw) => {
          let m: ServerMessage;
          try {
            m = JSON.parse(String(raw)) as ServerMessage;
          } catch {
            ws.terminate();
            return done({ ok: false, reason: 'unreachable', message: 'bad answer' });
          }
          if (m.t === 'denied') {
            ws.terminate();
            return done({
              ok: false,
              reason: m.reason,
              ...(m.retryAfterMs ? { retryAfterMs: m.retryAfterMs } : {}),
            });
          }
          if (m.t !== 'welcome') {
            ws.terminate();
            return done({ ok: false, reason: 'unreachable', message: 'bad answer' });
          }
          const client = new RemoteHostClient(ws);
          done({ ok: true, client, host: m.host, fingerprint, ...(m.device ? { device: m.device } : {}) });
        });
      });
      ws.on('error', (err) => done({ ok: false, reason: 'unreachable', message: err.message }));
      ws.on('close', () => done({ ok: false, reason: 'unreachable', message: 'closed' }));
    });
  }

  call(channel: string, args: unknown[]): Promise<unknown> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('disconnected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('timeout'));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ t: 'call', id, channel, args } satisfies ClientMessage));
    });
  }

  sendPty(f: PtyFrame): void {
    if (this.ws.readyState === WebSocket.OPEN)
      this.ws.send(JSON.stringify({ t: 'pty', f } satisfies ClientMessage));
  }

  /** Bytes queued on the socket (a slow link). */
  get buffered(): number {
    return this.ws.bufferedAmount;
  }

  close(): void {
    this.ws.close(1000, 'bye');
  }
}

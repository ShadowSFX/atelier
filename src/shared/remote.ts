import type { PtyFrame } from './ipc';

/**
 * Remote access: another Atelier connects to this computer's host over TLS (a self-signed certificate the client
 * pins the first time) and becomes one more view of it. The window's IPC contract travels as is: host channels
 * (HostInvoke) as calls, host events as events, terminal frames as frames.
 */

/** Bumped on incompatible changes; a host accepts clients from MIN_PROTOCOL up. */
export const PROTOCOL = 1;
export const MIN_PROTOCOL = 1;

export const DEFAULT_REMOTE_PORT = 47600;
/** Shortest password accepted for remote access. */
export const MIN_PASSWORD = 10;
/** Largest message either side accepts (a big paste, a workspace). */
export const REMOTE_MAX_MESSAGE = 8 * 1024 * 1024;

export interface HostInfo {
  /** The computer's name (what the client shows). */
  name: string;
  hostname: string;
  platform: string;
  home: string;
  version: string;
}

export type RemoteAuth =
  { kind: 'password'; password: string } | { kind: 'device'; id: string; token: string };

export type ClientHello = {
  t: 'hello';
  protocol: number;
  app: string;
  /** How the host lists this device ("Laptop de Ana"). */
  deviceName: string;
  auth: RemoteAuth;
};

export type DenyReason = 'password' | 'device' | 'locked' | 'protocol' | 'disabled' | 'busy';

export type ServerHello =
  | {
      t: 'welcome';
      protocol: number;
      host: HostInfo;
      /** Sent after a password: the device's own credentials, for later connections. */
      device?: { id: string; token: string };
    }
  | { t: 'denied'; reason: DenyReason; retryAfterMs?: number; protocol?: number };

export type ClientMessage =
  ClientHello | { t: 'call'; id: number; channel: string; args: unknown[] } | { t: 'pty'; f: PtyFrame };

export type ServerMessage =
  | ServerHello
  | { t: 'result'; id: number; ok: true; value: unknown }
  | { t: 'result'; id: number; ok: false; error: string }
  | { t: 'event'; channel: string; args: unknown[] }
  | { t: 'pty'; f: PtyFrame };

/** Remote access to this computer, as its settings page shows it. */
export interface RemoteAdminStatus {
  config: { enabled: boolean; bind: string; port: number };
  listening: boolean;
  error: string | null;
  hasPassword: boolean;
  fingerprint: string | null;
  clients: { id: string; deviceId: string; deviceName: string; address: string; since: number }[];
  devices: { id: string; name: string; createdAt: number; lastSeenAt: number }[];
}

/** A colon-separated SHA-256 fingerprint, shortened for people to compare (first 8 bytes). */
export function shortFingerprint(fp: string): string {
  return fp.split(':').slice(0, 8).join(':');
}

/** "host", "host:port", "[v6]:port" → host and port (the default port when it is left out). Null: not an address. */
export function parseAddress(input: string): { host: string; port: number } | null {
  const s = input
    .trim()
    .replace(/^wss?:\/\//i, '')
    .replace(/\/.*$/, '');
  if (!s) return null;
  const v6 = /^\[([0-9a-f:.]+)\](?::(\d+))?$/i.exec(s);
  const m = v6 ?? /^([^:\s]+)(?::(\d+))?$/.exec(s);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : DEFAULT_REMOTE_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!/^[A-Za-z0-9._:-]+$/.test(m[1]!)) return null;
  return { host: m[1]!, port };
}

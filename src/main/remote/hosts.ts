import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { safeStorage } from 'electron';
import type { SavedHostView } from '@shared/remote';
import { JsonStore } from '../../host/store/JsonStore';

/** An Atelier host this computer connected to: its pinned certificate and this device's token for it. */
export interface SavedHost {
  id: string;
  /** The host's computer name (from its welcome). */
  name: string;
  host: string;
  port: number;
  fingerprint: string;
  deviceId: string | null;
  /** The device token, encrypted with the OS keychain (safeStorage); null: sign in with the password again. */
  token: string | null;
  lastUsed: number;
}

export function viewOf(h: SavedHost): SavedHostView {
  const host = h.host.includes(':') ? `[${h.host}]` : h.host;
  return {
    id: h.id,
    name: h.name,
    address: `${host}:${h.port}`,
    fingerprint: h.fingerprint,
    remembered: !!h.token,
  };
}

export class SavedHosts {
  private readonly store: JsonStore<SavedHost[]>;

  constructor(userData: string) {
    this.store = new JsonStore<SavedHost[]>(join(userData, 'remote-hosts.json'), (raw) =>
      Array.isArray(raw)
        ? (raw as SavedHost[]).filter((h) => h && typeof h.host === 'string' && typeof h.port === 'number')
        : [],
    );
  }

  list(): SavedHost[] {
    return [...this.store.get()].sort((a, b) => b.lastUsed - a.lastUsed);
  }

  find(host: string, port: number): SavedHost | null {
    return (
      this.store.get().find((h) => h.host.toLowerCase() === host.toLowerCase() && h.port === port) ?? null
    );
  }

  byId(id: string): SavedHost | null {
    return this.store.get().find((h) => h.id === id) ?? null;
  }

  token(h: SavedHost): { id: string; token: string } | null {
    if (!h.token || !h.deviceId || !safeStorage.isEncryptionAvailable()) return null;
    try {
      return { id: h.deviceId, token: safeStorage.decryptString(Buffer.from(h.token, 'base64')) };
    } catch {
      return null;
    }
  }

  save(
    entry: Omit<SavedHost, 'id' | 'token' | 'lastUsed' | 'deviceId'> & {
      device?: { id: string; token: string } | null;
    },
  ): SavedHost {
    const old = this.find(entry.host, entry.port);
    const canKeep = safeStorage.isEncryptionAvailable();
    const token =
      entry.device === null
        ? null
        : entry.device && canKeep
          ? safeStorage.encryptString(entry.device.token).toString('base64')
          : (old?.token ?? null);
    const next: SavedHost = {
      id: old?.id ?? randomBytes(6).toString('base64url'),
      name: entry.name,
      host: entry.host,
      port: entry.port,
      fingerprint: entry.fingerprint,
      deviceId: entry.device === null ? null : (entry.device?.id ?? old?.deviceId ?? null),
      token,
      lastUsed: Date.now(),
    };
    this.store.set([...this.store.get().filter((h) => h.id !== next.id), next]);
    this.store.flushPending();
    return next;
  }

  /** The host revoked this device (or its password changed): sign in again with the password. */
  dropToken(id: string): void {
    this.store.set(this.store.get().map((h) => (h.id === id ? { ...h, token: null, deviceId: null } : h)));
    this.store.flushPending();
  }

  forget(id: string): void {
    this.store.set(this.store.get().filter((h) => h.id !== id));
    this.store.flushPending();
  }
}

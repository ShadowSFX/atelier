import { create } from 'zustand';
import type {
  ConnectAnswer,
  ConnectionState,
  ConnectRequest,
  RemoteAdminStatus,
  SavedHostView,
} from '@shared/remote';
import { api } from '../lib/api';
import { t, toast } from './app';

interface RemoteState {
  /** Where this window's host is. */
  connection: ConnectionState;
  /** Computers this one connected to. */
  hosts: SavedHostView[];
  /** Remote access to this computer (Settings); null until loaded. */
  admin: RemoteAdminStatus | null;
  /** The connect dialog, with the address to start from. */
  connecting: { address: string } | null;
}

export const useRemote = create<RemoteState>(() => ({
  connection: { state: 'local' },
  hosts: [],
  admin: null,
  connecting: null,
}));

export async function loadRemote(): Promise<void> {
  api.on('remote:connection', (connection) => useRemote.setState({ connection }));
  api.on('remote:changed', (admin) => useRemote.setState({ admin }));
  const [connection, hosts, admin] = await Promise.all([
    api.invoke('remote:connection'),
    api.invoke('remote:hosts'),
    api.invoke('remote:status'),
  ]);
  useRemote.setState({ connection, hosts, admin });
}

export function openConnect(address = ''): void {
  useRemote.setState({ connecting: { address } });
}

export function closeConnect(): void {
  useRemote.setState({ connecting: null });
}

/** Connects; on success main reloads the window on the other computer. */
export async function connectTo(req: ConnectRequest): Promise<ConnectAnswer> {
  try {
    return await api.invoke('remote:connect', req);
  } catch (err) {
    return { ok: false, reason: 'unreachable', message: err instanceof Error ? err.message : String(err) };
  }
}

export function disconnectRemote(): void {
  void api.invoke('remote:disconnect');
}

export async function forgetHost(id: string): Promise<void> {
  useRemote.setState({ hosts: await api.invoke('remote:forget', id) });
}

// ───────────── Remote access to this computer ─────────────

async function admin(fn: () => Promise<RemoteAdminStatus>): Promise<boolean> {
  try {
    useRemote.setState({ admin: await fn() });
    return true;
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 'error');
    return false;
  }
}

export const configureRemote = (patch: { enabled?: boolean; bind?: string; port?: number }) =>
  admin(() => api.invoke('remote:configure', patch));

export async function setRemotePassword(password: string): Promise<boolean> {
  if ([...password].length < 10) {
    toast(t('remote.passwordShort'), 'error');
    return false;
  }
  const ok = await admin(() => api.invoke('remote:set-password', password));
  if (ok) toast(t('remote.passwordSaved'), 'success');
  return ok;
}

export const revokeDevice = (id: string) => admin(() => api.invoke('remote:revoke', id));
export const kickClient = (id: string) => admin(() => api.invoke('remote:kick', id));

export async function openFirewall(): Promise<void> {
  const ok = await api.invoke('remote:open-firewall');
  toast(ok ? t('remote.firewallDone') : t('remote.firewallFailed'), ok ? 'success' : 'error');
}

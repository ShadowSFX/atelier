import { HOST_INVOKE, type HostInvoke } from '@shared/ipc';
import type { HostCore } from '../host/HostCore';
import { handle } from './ipc';
import type { RemoteConnection } from './remote/connection';

/**
 * Where the window's host channels go: this computer's host (in this process), or the remote Atelier the window is
 * connected to. While a connection is being re-established, calls fail (the window shows it is reconnecting).
 */
export class HostRouter {
  private connection: RemoteConnection | null = null;

  constructor(private readonly local: HostCore) {}

  useConnection(connection: RemoteConnection): void {
    this.connection = connection;
  }

  /** The window shows this computer's host. */
  isLocal(): boolean {
    return !this.connection || this.connection.state().state === 'local';
  }

  call<K extends keyof HostInvoke>(channel: K, args: Parameters<HostInvoke[K]>): unknown {
    if (!this.isLocal()) {
      const remote = this.connection!.remote();
      if (!remote) return Promise.reject(new Error('reconnecting'));
      return remote.call(channel, args as unknown[]);
    }
    const fn = this.local.handlers[channel] as (...a: unknown[]) => unknown;
    return fn(...(args as unknown[]));
  }

  /** Registers every host channel with ipcMain, routed through this router. */
  register(): void {
    for (const channel of Object.keys(HOST_INVOKE) as (keyof HostInvoke)[]) {
      handle(channel, ((...args: unknown[]) =>
        this.call(channel, args as Parameters<HostInvoke[typeof channel]>)) as never);
    }
  }
}

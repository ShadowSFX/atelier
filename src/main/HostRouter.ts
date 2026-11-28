import { HOST_INVOKE, type HostInvoke } from '@shared/ipc';
import type { HostCore } from '../host/HostCore';
import { handle } from './ipc';

/**
 * Where the window's host channels go. Today always this computer's host (in this process); a remote host is
 * another target behind the same calls.
 */
export class HostRouter {
  constructor(private readonly local: HostCore) {}

  call<K extends keyof HostInvoke>(channel: K, args: Parameters<HostInvoke[K]>): unknown {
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

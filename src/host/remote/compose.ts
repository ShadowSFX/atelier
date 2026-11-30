import { homedir, hostname } from 'node:os';
import type { HostInfo } from '@shared/remote';
import type { HostCore } from '../HostCore';
import { RemoteServer } from './RemoteServer';

/** This computer as a remote client sees it (the server says it is one: a client tells how to set it up). */
export function hostInfoFor(version: string, server = false): HostInfo {
  return {
    name: hostname(),
    hostname: hostname(),
    platform: process.platform,
    home: homedir(),
    version,
    ...(server ? { server: true } : {}),
  };
}

/**
 * Remote access to a host, as the desktop app and the Linux server both start it. End-to-end and packaged checks (a
 * throwaway profile only, ATELIER_USER_DATA) turn it on with a known password and address.
 */
export async function startRemote(opts: {
  host: HostCore;
  dir: string;
  hostInfo: () => HostInfo;
  changed: (remote: RemoteServer) => void;
  /** Keep trying to listen this often while it can't (the server: its address may come up after it). */
  retryMs?: number;
}): Promise<RemoteServer> {
  const remote: RemoteServer = new RemoteServer({
    host: opts.host,
    dir: opts.dir,
    hostInfo: opts.hostInfo,
    changed: () => opts.changed(remote),
    ...(opts.retryMs ? { retryMs: opts.retryMs } : {}),
  });
  const testListen = process.env.ATELIER_USER_DATA ? process.env.ATELIER_REMOTE_LISTEN : undefined;
  if (testListen && process.env.ATELIER_REMOTE_PASSWORD) {
    const [bind, port] = testListen.split(/:(?=\d+$)/);
    await remote.setPassword(process.env.ATELIER_REMOTE_PASSWORD);
    await remote.configure({ enabled: true, bind: bind || '127.0.0.1', port: Number(port) || 0 });
  } else await remote.start();
  return remote;
}

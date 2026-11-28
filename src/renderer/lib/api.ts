import type { AtelierApi } from '../../preload/api';
import { PTY_PORT_MESSAGE } from '../../preload/api';
import type { PtyFrame } from '@shared/ipc';

declare global {
  interface Window {
    atelier: AtelierApi;
  }
}

/** Main-process API (exposed by the preload). */
export const api: AtelierApi = window.atelier;

// ───────────── PTY data port ─────────────
// Output of every terminal arrives on one MessagePort, tagged with the terminal id.

type Listener = (frame: Extract<PtyFrame, { t: 'data' | 'exit' | 'size' | 'stale' }>) => void;
const listeners = new Map<string, Listener>();
/** Each terminal's browser panel: its frames and tabs. */
type BrowserListener = (frame: Extract<PtyFrame, { t: 'bframe' | 'btabs' }>) => void;
const browserListeners = new Map<string, BrowserListener>();
let port: MessagePort | null = null;
const outbox: PtyFrame[] = [];

window.addEventListener('message', (e) => {
  if (e.source !== window || e.data !== PTY_PORT_MESSAGE || !e.ports[0]) return;
  port?.close();
  port = e.ports[0];
  port.onmessage = (m: MessageEvent<PtyFrame>) => {
    const f = m.data;
    if (f.t === 'data' || f.t === 'exit' || f.t === 'size' || f.t === 'stale') listeners.get(f.id)?.(f);
    else if (f.t === 'bframe' || f.t === 'btabs') browserListeners.get(f.id)?.(f);
  };
  for (const f of outbox.splice(0)) port.postMessage(f);
});

export const ptyPort = {
  listen(id: string, listener: Listener): () => void {
    listeners.set(id, listener);
    return () => {
      if (listeners.get(id) === listener) listeners.delete(id);
    };
  },
  listenBrowser(id: string, listener: BrowserListener): () => void {
    browserListeners.set(id, listener);
    return () => {
      if (browserListeners.get(id) === listener) browserListeners.delete(id);
    };
  },
  post(frame: PtyFrame): void {
    if (port) port.postMessage(frame);
    else if (frame.t !== 'ack') outbox.push(frame);
  },
};

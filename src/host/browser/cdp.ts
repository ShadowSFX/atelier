import { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';

/** One CDP connection's wire: JSON messages in and out. */
export interface CdpTransport {
  send(text: string): void;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
  close(): void;
  readonly open: boolean;
}

/**
 * Chrome's --remote-debugging-pipe: commands on its fd 3, answers and events on its fd 4, each message ended by a
 * NUL. No port: nothing else on the machine can reach the browser.
 */
export function pipeTransport(toBrowser: Writable, fromBrowser: Readable): CdpTransport {
  const messages: ((text: string) => void)[] = [];
  const closes: (() => void)[] = [];
  let open = true;
  let buf = '';
  const closed = () => {
    if (!open) return;
    open = false;
    for (const l of closes) l();
  };
  fromBrowser.setEncoding('utf8');
  fromBrowser.on('data', (chunk: string) => {
    buf += chunk;
    for (let i = buf.indexOf('\0'); i >= 0; i = buf.indexOf('\0')) {
      const text = buf.slice(0, i);
      buf = buf.slice(i + 1);
      for (const l of messages) l(text);
    }
  });
  fromBrowser.on('close', closed);
  fromBrowser.on('error', closed);
  toBrowser.on('error', closed);
  return {
    send: (text) => {
      if (open) toBrowser.write(text + '\0');
    },
    onMessage: (l) => void messages.push(l),
    onClose: (l) => void closes.push(l),
    close: () => {
      toBrowser.end();
      closed();
    },
    get open() {
      return open;
    },
  };
}

/**
 * A Chrome DevTools Protocol connection to a whole browser (flat sessions: a target's commands carry its sessionId).
 * Just what Atelier needs: commands with their answers, and events.
 */
export class Cdp extends EventEmitter<{
  event: [method: string, params: Record<string, unknown>, sessionId: string | undefined];
  closed: [];
}> {
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();

  constructor(private readonly transport: CdpTransport) {
    super();
    transport.onMessage((raw) => {
      let m: {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
        result?: unknown;
        error?: { message: string };
      };
      try {
        m = JSON.parse(raw);
      } catch {
        return;
      }
      if (typeof m.id === 'number') {
        const w = this.waiting.get(m.id);
        if (!w) return;
        this.waiting.delete(m.id);
        if (m.error) w.reject(new Error(m.error.message));
        else w.resolve(m.result);
      } else if (m.method) this.emit('event', m.method, m.params ?? {}, m.sessionId);
    });
    transport.onClose(() => {
      for (const w of this.waiting.values()) w.reject(new Error('browser closed'));
      this.waiting.clear();
      this.emit('closed');
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (!this.transport.open) return Promise.reject(new Error('browser closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: (v) => resolve(v as T), reject });
      this.transport.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close(): void {
    this.transport.close();
  }
}

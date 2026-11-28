import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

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

  private constructor(private readonly ws: WebSocket) {
    super();
    ws.on('message', (raw) => {
      let m: {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
        result?: unknown;
        error?: { message: string };
      };
      try {
        m = JSON.parse(String(raw));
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
    ws.on('close', () => {
      for (const w of this.waiting.values()) w.reject(new Error('browser closed'));
      this.waiting.clear();
      this.emit('closed');
    });
    ws.on('error', () => undefined);
  }

  static connect(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
      ws.once('open', () => resolve(new Cdp(ws)));
      ws.once('error', reject);
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('browser closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: (v) => resolve(v as T), reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

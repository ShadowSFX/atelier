import type { CdpTransport } from './cdp';

interface Message {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown> | unknown;
  error?: unknown;
}

interface Client {
  open: boolean;
  listeners: ((text: string) => void)[];
  closes: (() => void)[];
  /** Target.setDiscoverTargets as this client asked it (target events reach it only while on). */
  discover: boolean;
  /** Browser-level Target.setAutoAttach as this client asked it. */
  autoAttach: boolean;
  /** It set a page size of its own (Emulation.setDeviceMetricsOverride) and hasn't dropped it. */
  sized: boolean;
  /** The one that shows the page (its size is the default the others fall back to). */
  shows: boolean;
}

/** How long a client that cleared its page size has to set another before the size counts as let go. */
const SIZE_SETTLE_MS = 300;

/** What a client of the mux may not do: the browser belongs to the terminal, not to whoever drives it. */
const REFUSED = new Set(['Browser.close', 'Browser.crash', 'Browser.crashGpuProcess']);
const TARGET_EVENTS = new Set([
  'Target.targetCreated',
  'Target.targetInfoChanged',
  'Target.targetDestroyed',
  'Target.targetCrashed',
]);

/**
 * Several CDP clients on one browser connection (the --remote-debugging-pipe Atelier keeps to itself): its own
 * screencast and tab list, and the terminal's Claude session through chrome-devtools-mcp. Each client sees the browser
 * as if it were alone on it:
 * - its command ids are its own (renumbered on the way to the browser);
 * - a session belongs to the client that attached it (or, auto-attached, to the clients that asked for that); its
 *   messages go only there, and nobody else may use it;
 * - target discovery and browser auto-attach are on while any client wants them, and a client that turns discovery
 *   on is told about the targets that already exist, as the browser would tell it;
 * - a client that leaves has its sessions detached and its auto-attach undone.
 */
export class CdpMux {
  private nextId = 1;
  private readonly clients = new Set<Client>();
  private readonly pending = new Map<
    number,
    { client: Client; id: number; method: string; targetId?: string } | { internal: (m: Message) => void }
  >();
  /** sessionId → the clients that may use it. */
  private readonly owners = new Map<string, Set<Client>>();
  /** Target.attachToTarget in flight, by target: its attachedToTarget event goes to the client that asked. */
  private readonly attaching = new Map<string, Client[]>();
  private discoverOn = false;
  private autoAttachOn = false;
  private readonly sizeListeners: ((released: boolean) => void)[] = [];

  constructor(private readonly browser: CdpTransport) {
    browser.onMessage((t) => this.fromBrowser(t));
    browser.onClose(() => {
      for (const c of [...this.clients]) this.drop(c);
    });
  }

  /**
   * A new client: a CDP connection of its own to the browser. `shows`: the one that shows the page (Atelier), told
   * when the others let go of a page size of theirs.
   */
  client(opts: { shows?: boolean } = {}): CdpTransport {
    const c: Client = {
      open: true,
      listeners: [],
      closes: [],
      discover: false,
      autoAttach: false,
      sized: false,
      shows: !!opts.shows,
    };
    this.clients.add(c);
    return {
      send: (text) => {
        if (c.open) this.fromClient(c, text);
      },
      onMessage: (l) => void c.listeners.push(l),
      onClose: (l) => void c.closes.push(l),
      close: () => this.drop(c),
      get open() {
        return c.open;
      },
    };
  }

  get size(): number {
    return this.clients.size;
  }

  /**
   * Another client changed the page's size: it set one of its own (`released` false: Chrome doesn't always send a
   * screencast frame for it, so whoever shows the page restarts its screencast), or it let go of the one it had set
   * (it cleared it, or it left: the browser doesn't fall back to another client's size by itself, so whoever shows
   * the page sets its own again).
   */
  onSize(l: (released: boolean) => void): void {
    this.sizeListeners.push(l);
  }

  /** Only once no other client holds a size of its own: that one still drives the page. */
  private releaseSize(): void {
    if ([...this.clients].some((x) => x.sized && !x.shows)) return;
    for (const l of this.sizeListeners) l(true);
  }

  // ───────────── Clients → browser ─────────────

  private fromClient(c: Client, text: string): void {
    let m: Message;
    try {
      m = JSON.parse(text) as Message;
    } catch {
      return;
    }
    if (!m || typeof m.id !== 'number' || typeof m.method !== 'string') return;
    const reply = (body: { result?: unknown; error?: unknown }) =>
      this.deliver(c, { id: m.id, ...body, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
    if (REFUSED.has(m.method))
      return reply({ error: { code: -32000, message: `${m.method} is not allowed` } });
    if (m.sessionId) {
      if (!this.owners.get(m.sessionId)?.has(c))
        return reply({ error: { code: -32001, message: 'Session with given id not found.' } });
      return this.forward(c, m);
    }
    if (m.method === 'Target.setDiscoverTargets') return void this.setDiscover(c, m, reply);
    if (m.method === 'Target.setAutoAttach') return this.setAutoAttach(c, m, reply);
    if (m.method === 'Target.attachToTarget' && typeof m.params?.targetId === 'string') {
      const q = this.attaching.get(m.params.targetId) ?? [];
      q.push(c);
      this.attaching.set(m.params.targetId, q);
    }
    this.forward(c, m);
  }

  private forward(c: Client, m: Message): void {
    const id = this.nextId++;
    this.pending.set(id, {
      client: c,
      id: m.id!,
      method: m.method!,
      ...(typeof m.params?.targetId === 'string' ? { targetId: m.params.targetId } : {}),
    });
    this.browser.send(JSON.stringify({ ...m, id }));
  }

  /** A command of the mux's own. */
  private internal(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Message> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, { internal: resolve });
      this.browser.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  private async setDiscover(
    c: Client,
    m: Message,
    reply: (b: { result?: unknown; error?: unknown }) => void,
  ): Promise<void> {
    c.discover = !!m.params?.discover;
    const union = [...this.clients].some((x) => x.discover);
    if (union !== this.discoverOn) {
      this.discoverOn = union;
      return this.forward(c, { ...m, params: { ...m.params, discover: union } });
    }
    // The browser already discovers for someone else: this client learns the targets as the browser would say them.
    if (c.discover) {
      const filter = m.params?.filter;
      const r = await this.internal('Target.getTargets', filter ? { filter } : {});
      const infos = ((r.result as { targetInfos?: unknown[] } | undefined)?.targetInfos ?? []) as unknown[];
      for (const targetInfo of infos)
        this.deliver(c, { method: 'Target.targetCreated', params: { targetInfo } });
    }
    reply({ result: {} });
  }

  private setAutoAttach(
    c: Client,
    m: Message,
    reply: (b: { result?: unknown; error?: unknown }) => void,
  ): void {
    c.autoAttach = !!m.params?.autoAttach;
    const union = [...this.clients].some((x) => x.autoAttach);
    if (c.autoAttach || union !== this.autoAttachOn) {
      this.autoAttachOn = union;
      return this.forward(c, { ...m, params: { ...m.params, autoAttach: union } });
    }
    reply({ result: {} });
  }

  // ───────────── Browser → clients ─────────────

  private fromBrowser(text: string): void {
    let m: Message;
    try {
      m = JSON.parse(text) as Message;
    } catch {
      return;
    }
    if (typeof m.id === 'number') {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if ('internal' in p) return p.internal(m);
      const sessionId =
        p.method === 'Target.attachToTarget'
          ? (m.result as { sessionId?: string } | undefined)?.sessionId
          : undefined;
      if (p.targetId && p.method === 'Target.attachToTarget') this.doneAttaching(p.targetId, p.client);
      if (!p.client.open) {
        // It left before the browser answered: what it attached is let go.
        if (sessionId) void this.internal('Target.detachFromTarget', { sessionId });
        return;
      }
      if (sessionId) this.own(sessionId, p.client);
      if (!m.error && p.method === 'Emulation.setDeviceMetricsOverride') {
        p.client.sized = true;
        if (!p.client.shows) for (const l of this.sizeListeners) l(false);
      }
      this.deliver(p.client, { ...m, id: p.id });
      if (
        !m.error &&
        p.method === 'Emulation.clearDeviceMetricsOverride' &&
        p.client.sized &&
        !p.client.shows
      ) {
        // Tools clear and set again in a row (emulate): released only if no new size follows.
        const c = p.client;
        c.sized = false;
        setTimeout(() => c.open && !c.sized && this.releaseSize(), SIZE_SETTLE_MS);
      }
      return;
    }
    if (!m.method) return;
    const params = m.params ?? {};
    if (m.sessionId) {
      // Inside a session: what it attaches (its iframes, workers) belongs to whoever owns the session.
      const owners = this.owners.get(m.sessionId);
      if (m.method === 'Target.attachedToTarget' && typeof params.sessionId === 'string')
        for (const c of owners ?? []) this.own(params.sessionId, c);
      for (const c of [...(owners ?? [])]) this.deliver(c, m);
      if (m.method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string')
        this.owners.delete(params.sessionId);
      return;
    }
    if (m.method === 'Target.attachedToTarget' && typeof params.sessionId === 'string') {
      const targetId = (params.targetInfo as { targetId?: string } | undefined)?.targetId;
      const asked = targetId ? this.attaching.get(targetId)?.[0] : undefined;
      // An attachToTarget of one client, or the browser's auto-attach for those that asked for it.
      const to = asked ? [asked] : [...this.clients].filter((c) => c.autoAttach);
      if (asked && targetId) this.doneAttaching(targetId, asked);
      if (to.length === 0)
        return void this.internal('Target.detachFromTarget', { sessionId: params.sessionId });
      for (const c of to) {
        this.own(params.sessionId, c);
        this.deliver(c, m);
      }
      return;
    }
    if (m.method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string') {
      for (const c of [...(this.owners.get(params.sessionId) ?? [])]) this.deliver(c, m);
      this.owners.delete(params.sessionId);
      return;
    }
    const to = TARGET_EVENTS.has(m.method) ? [...this.clients].filter((c) => c.discover) : [...this.clients];
    for (const c of to) this.deliver(c, m);
  }

  private doneAttaching(targetId: string, c: Client): void {
    const q = this.attaching.get(targetId);
    const i = q?.indexOf(c) ?? -1;
    if (q && i >= 0) q.splice(i, 1);
    if (q && q.length === 0) this.attaching.delete(targetId);
  }

  private own(sessionId: string, c: Client): void {
    let s = this.owners.get(sessionId);
    if (!s) this.owners.set(sessionId, (s = new Set()));
    s.add(c);
  }

  private deliver(c: Client, m: Message): void {
    if (!c.open) return;
    const text = JSON.stringify(m);
    for (const l of c.listeners) l(text);
  }

  private drop(c: Client): void {
    if (!c.open) return;
    c.open = false;
    this.clients.delete(c);
    const detached: Promise<Message>[] = [];
    for (const [sessionId, owners] of [...this.owners]) {
      if (!owners.delete(c) || owners.size > 0) continue;
      this.owners.delete(sessionId);
      if (this.browser.open) detached.push(this.internal('Target.detachFromTarget', { sessionId }));
    }
    // Its page size went with its sessions.
    if (c.sized && this.browser.open) void Promise.all(detached).then(() => this.releaseSize());
    for (const [targetId, q] of [...this.attaching]) {
      const rest = q.filter((x) => x !== c);
      if (rest.length) this.attaching.set(targetId, rest);
      else this.attaching.delete(targetId);
    }
    if (this.browser.open) {
      if (this.discoverOn && ![...this.clients].some((x) => x.discover)) {
        this.discoverOn = false;
        void this.internal('Target.setDiscoverTargets', { discover: false });
      }
      // Nobody left to let new targets run: auto-attach (and its pause on start) is undone.
      if (this.autoAttachOn && ![...this.clients].some((x) => x.autoAttach)) {
        this.autoAttachOn = false;
        void this.internal('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false });
      }
    }
    for (const l of c.closes) l();
  }
}

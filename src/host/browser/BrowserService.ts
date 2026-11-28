import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { BrowserCommand, BrowserInput, BrowserOpen, BrowserState, BrowserTab } from '@shared/browser';
import { toUrl } from '@shared/browser';
import type { PtyFrame } from '@shared/ipc';
import { log } from '../log';
import { which } from '../pty/profiles';
import { Cdp } from './cdp';

/** How long a browser has to open its DevTools port. */
const START_TIMEOUT_MS = 20_000;

interface Viewer {
  /** A frame was sent and not drawn yet: the next one waits (each view draws at its own pace). */
  busy: boolean;
}

interface Instance {
  terminalId: string;
  port: number;
  /** null: a browser left running by a previous Atelier (adopted through its profile), closed over CDP. */
  proc: ChildProcess | null;
  cdp: Cdp;
  tabs: Map<string, BrowserTab>;
  active: string | null;
  /** The CDP session of the tab being shown (its screencast). */
  session: string | null;
  viewers: Map<string, Viewer>;
  /** The screencast frame waiting for the views to draw it before Chrome sends the next. */
  pendingAck: number | null;
  size: { width: number; height: number; dpr: number };
  /** Refreshes titles and addresses while someone watches (Chrome doesn't report every title change). */
  refresh: NodeJS.Timeout | null;
}

export interface BrowserDeps {
  /** Where each terminal's browser profile lives (its own cookies and logins). */
  dir: string;
  headless: () => boolean;
  /** Sends a frame to a view (a window or a remote client). */
  post: (viewId: string, frame: PtyFrame) => void;
}

/** Chrome, Edge or Chromium on this computer. */
export function findBrowser(): string | null {
  const env = process.env;
  const candidates =
    process.platform === 'win32'
      ? [
          join(env.PROGRAMFILES ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(
            env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)',
            'Google',
            'Chrome',
            'Application',
            'chrome.exe',
          ),
          join(env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(
            env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)',
            'Microsoft',
            'Edge',
            'Application',
            'msedge.exe',
          ),
          join(env.PROGRAMFILES ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        ]
      : [];
  for (const c of candidates) if (c && existsSync(c)) return c;
  for (const name of [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'microsoft-edge',
  ])
    if (process.platform !== 'win32') {
      const found = which(name);
      if (found) return found;
    }
  return null;
}

/** Where Atelier keeps a terminal browser's debugging port, in its profile. */
const PORT_FILE = 'atelier-port';

/** The port kept in a profile (Atelier's file, else Chrome's DevToolsActivePort); null when there is none. */
function savedPort(profile: string): number | null {
  for (const name of [PORT_FILE, 'DevToolsActivePort']) {
    try {
      const n = Number(readFileSync(join(profile, name), 'utf8').split(/\r?\n/)[0]);
      if (Number.isInteger(n) && n > 0 && n < 65536) return n;
    } catch {
      /* not there */
    }
  }
  return null;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => (a && typeof a === 'object' ? resolve(a.port) : reject(new Error('no port'))));
    });
  });
}

/**
 * One browser per terminal, started when first needed (the window opens its panel, or its Claude session asks for
 * it), with its own profile and a debugging port on loopback that only that terminal's Claude session is told about.
 * Its tabs are shown live in the views (a screencast of the tab on screen) and take their mouse and keyboard.
 */
export class BrowserService {
  private readonly instances = new Map<string, Instance>();
  private readonly starting = new Map<string, Promise<Instance>>();
  /** The port each terminal's browser got: the same one when it starts again (Claude keeps its address). */
  private readonly ports = new Map<string, number>();

  constructor(private readonly deps: BrowserDeps) {}

  available(): boolean {
    return findBrowser() !== null;
  }

  /** The terminal's browser, started if needed; its DevTools address (for chrome-devtools-mcp). */
  async endpoint(terminalId: string): Promise<string> {
    const i = await this.ensure(terminalId);
    return `http://127.0.0.1:${i.port}`;
  }

  private ensure(terminalId: string): Promise<Instance> {
    const running = this.instances.get(terminalId);
    if (running) return Promise.resolve(running);
    let p = this.starting.get(terminalId);
    if (!p) {
      p = this.start(terminalId).finally(() => this.starting.delete(terminalId));
      this.starting.set(terminalId, p);
    }
    return p;
  }

  private async start(terminalId: string): Promise<Instance> {
    const exe = findBrowser();
    if (!exe) throw new Error('no-browser');
    const profile = join(this.deps.dir, terminalId.replace(/[^\w-]/g, '_'));
    // The port is kept in the profile: after a crash, the next host starts on the same one (finding the browser that
    // still runs there). Chrome only writes DevToolsActivePort for port 0.
    const port = this.ports.get(terminalId) ?? savedPort(profile) ?? (await freePort());
    this.ports.set(terminalId, port);
    try {
      mkdirSync(profile, { recursive: true });
      writeFileSync(join(profile, PORT_FILE), String(port));
    } catch {
      /* the profile folder can't be written: Chrome will say so */
    }
    const args = [
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
      '--window-size=1280,800',
      ...(this.deps.headless() ? ['--headless=new'] : []),
      'about:blank',
    ];
    let proc: ChildProcess | null = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
    let wsUrl: string;
    try {
      wsUrl = await this.debuggerUrl(port, proc);
    } catch (err) {
      // A browser left running on this profile by an Atelier that crashed: the new one handed over to it and
      // exited. It wrote its port in the profile: adopt it.
      const adopted = await this.adopt(profile);
      if (!adopted) {
        this.ports.delete(terminalId); // the port may be taken: another one next time
        throw err;
      }
      proc = null;
      wsUrl = adopted;
    }
    const cdp = await Cdp.connect(wsUrl);
    const inst: Instance = {
      terminalId,
      port: Number(new URL(wsUrl).port) || port,
      proc,
      cdp,
      tabs: new Map(),
      active: null,
      session: null,
      viewers: new Map(),
      pendingAck: null,
      size: { width: 1280, height: 800, dpr: 1 },
      refresh: null,
    };
    this.instances.set(terminalId, inst);
    proc?.once('exit', () => this.gone(inst));
    cdp.on('closed', () => this.gone(inst));
    cdp.on('event', (method, params, sessionId) => this.onEvent(inst, method, params, sessionId));
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await cdp.send<{
      targetInfos: { targetId: string; type: string; title: string; url: string }[];
    }>('Target.getTargets');
    for (const t of targetInfos)
      if (t.type === 'page') inst.tabs.set(t.targetId, { id: t.targetId, title: t.title, url: t.url });
    const first = [...inst.tabs.keys()][0];
    if (first) await this.show(inst, first);
    log.info(`browser for ${terminalId} on port ${port}`);
    return inst;
  }

  /** The DevTools address of a browser already running on this profile (the port Atelier kept there). */
  private async adopt(profile: string): Promise<string | null> {
    const port = savedPort(profile);
    if (!port) return null;
    try {
      const v = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as {
        webSocketDebuggerUrl?: string;
      };
      return v.webSocketDebuggerUrl ?? null;
    } catch {
      return null;
    }
  }

  private async debuggerUrl(port: number, proc: ChildProcess): Promise<string> {
    const until = Date.now() + START_TIMEOUT_MS;
    let exited = false;
    proc.once('exit', () => (exited = true));
    while (Date.now() < until && !exited) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`);
        const v = (await r.json()) as { webSocketDebuggerUrl?: string };
        if (v.webSocketDebuggerUrl) return v.webSocketDebuggerUrl;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    proc.kill();
    throw new Error(exited ? 'the browser exited' : 'the browser did not open its debugging port');
  }

  private gone(inst: Instance): void {
    if (this.instances.get(inst.terminalId) !== inst) return;
    this.instances.delete(inst.terminalId);
    this.watch(inst, false);
    for (const viewId of inst.viewers.keys())
      this.deps.post(viewId, { t: 'btabs', id: inst.terminalId, tabs: [], active: null, closed: true });
  }

  // ───────────── Tabs and screencast ─────────────

  private state(inst: Instance): BrowserState {
    return { tabs: [...inst.tabs.values()], active: inst.active };
  }

  private broadcastTabs(inst: Instance): void {
    const s = this.state(inst);
    for (const viewId of inst.viewers.keys())
      this.deps.post(viewId, { t: 'btabs', id: inst.terminalId, ...s });
  }

  /** Keeps the tab list current while views show it: titles set by scripts don't always come as events. */
  private watch(inst: Instance, on: boolean): void {
    if (!on) {
      if (inst.refresh) clearInterval(inst.refresh);
      inst.refresh = null;
      return;
    }
    if (inst.refresh) return;
    inst.refresh = setInterval(() => void this.refreshTabs(inst), 1000);
    inst.refresh.unref?.();
  }

  private async refreshTabs(inst: Instance): Promise<void> {
    const r = await inst.cdp
      .send<{ targetInfos: { targetId: string; type: string; title: string; url: string }[] }>(
        'Target.getTargets',
      )
      .catch(() => null);
    if (!r) return;
    let changed = false;
    for (const t of r.targetInfos) {
      if (t.type !== 'page') continue;
      const old = inst.tabs.get(t.targetId);
      if (old && old.title === t.title && old.url === t.url) continue;
      inst.tabs.set(t.targetId, { id: t.targetId, title: t.title, url: t.url });
      changed = true;
    }
    if (changed) this.broadcastTabs(inst);
  }

  private onEvent(
    inst: Instance,
    method: string,
    p: Record<string, unknown>,
    sessionId: string | undefined,
  ): void {
    const info = p.targetInfo as { targetId: string; type: string; title: string; url: string } | undefined;
    switch (method) {
      case 'Target.targetCreated':
        if (info?.type !== 'page') return;
        inst.tabs.set(info.targetId, { id: info.targetId, title: info.title, url: info.url });
        // A new tab (opened by Claude, or by the page) comes to the front: the views see what happens.
        void this.show(inst, info.targetId).catch(() => undefined);
        return this.broadcastTabs(inst);
      case 'Target.targetInfoChanged':
        if (info?.type !== 'page' || !inst.tabs.has(info.targetId)) return;
        inst.tabs.set(info.targetId, { id: info.targetId, title: info.title, url: info.url });
        return this.broadcastTabs(inst);
      case 'Target.targetDestroyed': {
        const id = p.targetId as string;
        if (!inst.tabs.delete(id)) return;
        if (inst.active === id) {
          inst.active = null;
          inst.session = null;
          const next = [...inst.tabs.keys()].at(-1);
          if (next) void this.show(inst, next).catch(() => undefined);
        }
        return this.broadcastTabs(inst);
      }
      case 'Page.screencastFrame':
        if (sessionId !== inst.session) return;
        return this.frame(
          inst,
          p as { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } },
        );
    }
  }

  /** Shows a tab: its screencast replaces the previous tab's. */
  private async show(inst: Instance, targetId: string): Promise<void> {
    if (inst.active === targetId && inst.session) return;
    const old = inst.session;
    inst.active = targetId;
    inst.session = null;
    inst.pendingAck = null;
    if (old) void inst.cdp.send('Target.detachFromTarget', { sessionId: old }).catch(() => undefined);
    const { sessionId } = await inst.cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    if (inst.active !== targetId) return; // another tab was asked for meanwhile
    inst.session = sessionId;
    await inst.cdp.send('Page.enable', {}, sessionId);
    await this.applySize(inst);
    if (inst.viewers.size > 0) await this.startCast(inst);
    this.broadcastTabs(inst);
  }

  private async applySize(inst: Instance): Promise<void> {
    if (!inst.session) return;
    const { width, height, dpr } = inst.size;
    await inst.cdp
      .send(
        'Emulation.setDeviceMetricsOverride',
        { width, height, deviceScaleFactor: dpr, mobile: false },
        inst.session,
      )
      .catch(() => undefined);
  }

  private async startCast(inst: Instance): Promise<void> {
    if (!inst.session) return;
    const { width, height, dpr } = inst.size;
    await inst.cdp
      .send(
        'Page.startScreencast',
        {
          format: 'jpeg',
          quality: 70,
          maxWidth: Math.round(width * dpr),
          maxHeight: Math.round(height * dpr),
        },
        inst.session,
      )
      .catch(() => undefined);
  }

  private frame(
    inst: Instance,
    f: { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } },
  ): void {
    let sent = false;
    for (const [viewId, v] of inst.viewers) {
      if (v.busy) continue;
      v.busy = true;
      sent = true;
      this.deps.post(viewId, {
        t: 'bframe',
        id: inst.terminalId,
        data: f.data,
        w: f.metadata.deviceWidth,
        h: f.metadata.deviceHeight,
      });
    }
    // Chrome sends the next frame once this one is acknowledged: when a view has drawn it (or nobody looks).
    if (sent) inst.pendingAck = f.sessionId;
    else this.ackFrame(inst, f.sessionId);
  }

  private ackFrame(inst: Instance, frameId: number): void {
    if (!inst.session) return;
    void inst.cdp
      .send('Page.screencastFrameAck', { sessionId: frameId }, inst.session)
      .catch(() => undefined);
  }

  /** A view drew its frame. */
  drawn(terminalId: string, viewId: string): void {
    const inst = this.instances.get(terminalId);
    const v = inst?.viewers.get(viewId);
    if (!inst || !v) return;
    v.busy = false;
    if (inst.pendingAck !== null && [...inst.viewers.values()].every((x) => !x.busy)) {
      const id = inst.pendingAck;
      inst.pendingAck = null;
      this.ackFrame(inst, id);
    }
  }

  // ───────────── Views ─────────────

  async open(terminalId: string, viewId: string): Promise<BrowserOpen> {
    let inst: Instance;
    try {
      inst = await this.ensure(terminalId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'no-browser') return { ok: false, error: 'no-browser' };
      log.warn('browser failed to start', err);
      return { ok: false, error: 'failed', detail: msg };
    }
    const first = inst.viewers.size === 0;
    inst.viewers.set(viewId, { busy: false });
    this.watch(inst, true);
    if (!inst.active) {
      const { targetId } = await inst.cdp.send<{ targetId: string }>('Target.createTarget', {
        url: 'about:blank',
      });
      await this.show(inst, targetId).catch(() => undefined);
    } else if (first) await this.startCast(inst);
    return { ok: true, ...this.state(inst) };
  }

  closeView(terminalId: string, viewId: string): void {
    const inst = this.instances.get(terminalId);
    if (!inst || !inst.viewers.delete(viewId)) return;
    if (inst.viewers.size === 0) {
      this.watch(inst, false);
      if (inst.session) void inst.cdp.send('Page.stopScreencast', {}, inst.session).catch(() => undefined);
      inst.pendingAck = null;
    } else this.drawn(terminalId, viewId);
  }

  /** A view went away (a window reloaded, a remote client left): it watches nothing any more. */
  dropView(viewId: string): void {
    for (const inst of this.instances.values()) this.closeView(inst.terminalId, viewId);
  }

  async command(terminalId: string, c: BrowserCommand): Promise<void> {
    const inst = this.instances.get(terminalId);
    if (!inst || !c || typeof c !== 'object') return;
    const s = inst.session;
    switch (c.kind) {
      case 'navigate': {
        const url = toUrl(String(c.url ?? ''));
        if (url && s) await inst.cdp.send('Page.navigate', { url }, s);
        return;
      }
      case 'back':
      case 'forward': {
        if (!s) return;
        const h = await inst.cdp.send<{ currentIndex: number; entries: { id: number }[] }>(
          'Page.getNavigationHistory',
          {},
          s,
        );
        const e = h.entries[h.currentIndex + (c.kind === 'back' ? -1 : 1)];
        if (e) await inst.cdp.send('Page.navigateToHistoryEntry', { entryId: e.id }, s);
        return;
      }
      case 'reload':
        if (s) await inst.cdp.send('Page.reload', {}, s);
        return;
      case 'new-tab': {
        const url = (c.url && toUrl(c.url)) || 'about:blank';
        await inst.cdp.send('Target.createTarget', { url });
        return;
      }
      case 'close-tab':
        if (inst.tabs.has(c.id)) await inst.cdp.send('Target.closeTarget', { targetId: c.id });
        return;
      case 'activate':
        if (inst.tabs.has(c.id)) await this.show(inst, c.id);
        return;
      case 'resize': {
        const width = Math.max(200, Math.min(4096, Math.round(Number(c.width) || 0)));
        const height = Math.max(150, Math.min(4096, Math.round(Number(c.height) || 0)));
        const dpr = Math.max(1, Math.min(3, Number(c.dpr) || 1));
        inst.size = { width, height, dpr };
        await this.applySize(inst);
        if (inst.viewers.size > 0) await this.startCast(inst);
        return;
      }
    }
  }

  /** Mouse and keyboard from a view, on the tab on screen. */
  input(terminalId: string, ev: BrowserInput): void {
    const inst = this.instances.get(terminalId);
    const s = inst?.session;
    if (!inst || !s || !ev || typeof ev !== 'object') return;
    const send = (m: string, p: Record<string, unknown>) =>
      void inst.cdp.send(m, p, s).catch(() => undefined);
    if (ev.kind === 'mouse') {
      send('Input.dispatchMouseEvent', {
        type: ev.type,
        x: Number(ev.x) || 0,
        y: Number(ev.y) || 0,
        button: ev.button,
        buttons: ev.buttons | 0,
        clickCount: ev.clickCount | 0,
        modifiers: ev.modifiers | 0,
        ...(ev.type === 'mouseWheel'
          ? { deltaX: Number(ev.deltaX) || 0, deltaY: Number(ev.deltaY) || 0 }
          : {}),
      });
    } else if (ev.kind === 'key') {
      send('Input.dispatchKeyEvent', {
        type: ev.type,
        key: String(ev.key ?? ''),
        code: String(ev.code ?? ''),
        windowsVirtualKeyCode: ev.keyCode | 0,
        nativeVirtualKeyCode: ev.keyCode | 0,
        modifiers: ev.modifiers | 0,
        ...(ev.text
          ? { text: String(ev.text).slice(0, 16), unmodifiedText: String(ev.text).slice(0, 16) }
          : {}),
      });
    } else if (ev.kind === 'text') send('Input.insertText', { text: String(ev.text ?? '').slice(0, 10_000) });
  }

  // ───────────── Closing ─────────────

  /** The terminal closed: its browser goes (its profile stays, like its screen, until the terminal is forgotten). */
  stop(terminalId: string): void {
    const inst = this.instances.get(terminalId);
    this.starting.delete(terminalId);
    if (!inst) return;
    this.instances.delete(terminalId);
    this.watch(inst, false);
    // An adopted browser has no process of ours: it is asked to close.
    if (inst.proc) inst.proc.kill();
    else void inst.cdp.send('Browser.close').catch(() => undefined);
    inst.cdp.close();
  }

  /** The terminal is gone for good: its browser profile too. */
  forget(terminalId: string): void {
    this.stop(terminalId);
    this.ports.delete(terminalId);
    const profile = join(this.deps.dir, terminalId.replace(/[^\w-]/g, '_'));
    // The browser may hold its files a moment after it was killed.
    setTimeout(
      () => rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }),
      1500,
    ).unref?.();
  }

  stopAll(): void {
    for (const id of [...this.instances.keys()]) this.stop(id);
  }
}

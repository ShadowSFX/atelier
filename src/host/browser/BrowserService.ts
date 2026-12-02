import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statfsSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { BrowserCommand, BrowserInput, BrowserOpen, BrowserState, BrowserTab } from '@shared/browser';
import { toUrl } from '@shared/browser';
import type { PtyFrame } from '@shared/ipc';
import { log } from '../log';
import { which } from '../pty/profiles';
import { Cdp, pipeTransport } from './cdp';
import { CdpMux } from './CdpMux';

/** How long a browser has to answer on its pipe. */
const START_TIMEOUT_MS = 20_000;

/** This computer's window (remote views are `remote:<id>`; on the Linux server every view is remote). */
const isLocalView = (viewId: string) => viewId === 'local';
/** After the page changes size, how long until the screencast restarts (one restart for a burst of changes). */
const RECAST_MS = 200;
/** JPEG quality of the screencast sent to other computers (70 blurred the edges of text). */
const FRAME_QUALITY = 90;

interface Viewer {
  /** A frame was sent and not drawn yet: the next one waits (each view draws at its own pace). */
  busy: boolean;
}

interface Instance {
  terminalId: string;
  proc: ChildProcess;
  /** The browser's pipe, shared by Atelier (cdp) and the terminal's Claude session (its endpoint). */
  mux: CdpMux;
  cdp: Cdp;
  tabs: Map<string, BrowserTab>;
  active: string | null;
  /** The CDP session of the tab being shown (its screencast). */
  session: string | null;
  viewers: Map<string, Viewer>;
  /** The screencast frame waiting for the views to draw it before Chrome sends the next. */
  pendingAck: number | null;
  /** The page size of the last frame, and the screencast restart that follows a change of it. */
  frameSize: string;
  recast: NodeJS.Timeout | null;
  size: { width: number; height: number; dpr: number };
  /** The screencast's format: PNG (lossless) while every view is on this computer, JPEG once one is remote. */
  png: boolean;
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

/** A small /dev/shm (containers): Chromium must not keep its shared memory there. */
function smallShm(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const s = statfsSync('/dev/shm');
    return s.blocks * s.bsize < 512 * 1024 * 1024;
  } catch {
    return false;
  }
}

/**
 * The address a terminal's Claude session drives its browser at (chrome-devtools-mcp --wsEndpoint): loopback, but
 * only with the path's secret. Anything else (Chrome's /json, a guessed path) gets a 404. Each connection is one more
 * client of the browser's own pipe (CdpMux); the browser starts on the first one.
 */
interface Endpoint {
  server: HttpServer;
  wss: WebSocketServer;
  url: string;
}

/**
 * One browser per terminal, started when first needed (the window opens its panel, or its Claude session connects),
 * with its own profile. Atelier talks to it over --remote-debugging-pipe: no debugging port, so no other process on
 * the machine can drive it; the terminal's Claude session gets a secret address of its own (`endpoint`). Its tabs are
 * shown live in the views (a screencast of the tab on screen) and take their mouse and keyboard.
 */
export class BrowserService {
  private readonly instances = new Map<string, Instance>();
  private readonly starting = new Map<string, Promise<Instance>>();
  private readonly endpoints = new Map<string, Promise<Endpoint>>();

  constructor(private readonly deps: BrowserDeps) {}

  available(): boolean {
    return findBrowser() !== null;
  }

  /** The address the terminal's Claude session drives its browser at; nothing starts until it connects. */
  async endpoint(terminalId: string): Promise<string> {
    let p = this.endpoints.get(terminalId);
    if (!p) {
      p = this.listen(terminalId);
      this.endpoints.set(terminalId, p);
      p.catch(() => this.endpoints.delete(terminalId));
    }
    return (await p).url;
  }

  private async listen(terminalId: string): Promise<Endpoint> {
    const secret = randomBytes(32).toString('base64url');
    const path = `/devtools/browser/${secret}`;
    const wanted = Buffer.from(path);
    const server = createHttpServer((_req, res) => res.writeHead(404).end());
    const wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: 256 * 1024 * 1024,
    });
    server.on('upgrade', (req, socket, head) => {
      const got = Buffer.from(req.url ?? '');
      if (got.length !== wanted.length || !timingSafeEqual(got, wanted)) {
        socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
        return;
      }
      socket.pause();
      this.ensure(terminalId).then(
        (inst) => {
          // Paused while the browser started: ws reads it from here on.
          socket.resume();
          wss.handleUpgrade(req, socket, head, (ws) => {
            const client = inst.mux.client();
            client.onMessage((text) => ws.readyState === ws.OPEN && ws.send(text));
            client.onClose(() => ws.close());
            ws.on('message', (data) => client.send(String(data)));
            ws.on('close', () => client.close());
            ws.on('error', () => ws.terminate());
          });
        },
        (err: unknown) => {
          log.warn('browser for its Claude session failed to start', err);
          socket.destroy();
        },
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    return { server, wss, url: `ws://127.0.0.1:${port}${path}` };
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
    try {
      mkdirSync(profile, { recursive: true });
      // Atelier before this version kept the debugging port there; the browser has none now.
      rmSync(join(profile, 'atelier-port'), { force: true });
    } catch {
      /* the profile folder can't be written: the browser will say so */
    }
    const args = [
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
      '--window-size=1280,800',
      ...(smallShm() ? ['--disable-dev-shm-usage'] : []),
      ...(this.deps.headless() ? ['--headless=new'] : []),
      'about:blank',
    ];
    // fd 3: commands to the browser, fd 4: its answers. The browser exits when they close (Atelier gone).
    const proc = spawn(exe, args, {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const transport = pipeTransport(proc.stdio[3] as Writable, proc.stdio[4] as Readable);
    const mux = new CdpMux(transport);
    const cdp = new Cdp(mux.client({ shows: true }));
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the browser did not answer')), START_TIMEOUT_MS);
        proc.once('exit', () => reject(new Error('the browser exited')));
        proc.once('error', reject);
        cdp.send('Browser.getVersion').then(
          () => (clearTimeout(timer), resolve()),
          (e: unknown) => (clearTimeout(timer), reject(e as Error)),
        );
      });
    } catch (err) {
      proc.kill();
      throw err;
    }
    // The terminal closed while its browser was starting.
    if (!this.starting.has(terminalId)) {
      proc.kill();
      throw new Error('stopped');
    }
    const inst: Instance = {
      terminalId,
      proc,
      mux,
      cdp,
      tabs: new Map(),
      active: null,
      session: null,
      viewers: new Map(),
      pendingAck: null,
      frameSize: '',
      recast: null,
      size: { width: 1280, height: 800, dpr: 1 },
      png: true,
      refresh: null,
    };
    this.instances.set(terminalId, inst);
    proc.once('exit', () => this.gone(inst));
    cdp.on('closed', () => this.gone(inst));
    cdp.on('event', (method, params, sessionId) => this.onEvent(inst, method, params, sessionId));
    // Claude's tools may give the page a size of their own (emulate); once they drop it, the panel's size again.
    mux.onSize((released) => {
      if (released) void this.applySize(inst, true);
      this.recast(inst);
    });
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await cdp.send<{
      targetInfos: { targetId: string; type: string; title: string; url: string }[];
    }>('Target.getTargets');
    for (const t of targetInfos)
      if (t.type === 'page') inst.tabs.set(t.targetId, { id: t.targetId, title: t.title, url: t.url });
    const first = [...inst.tabs.keys()][0];
    if (first) await this.show(inst, first);
    log.info(`browser for ${terminalId} started`);
    return inst;
  }

  private gone(inst: Instance): void {
    if (this.instances.get(inst.terminalId) !== inst) return;
    this.instances.delete(inst.terminalId);
    this.watch(inst, false);
    if (inst.recast) clearTimeout(inst.recast);
    inst.cdp.close();
    for (const viewId of inst.viewers.keys())
      this.deps.post(viewId, { t: 'btabs', id: inst.terminalId, tabs: [], active: null, closed: true });
  }

  /** The tab on screen's session, once it is attached (a command right after the panel opened waits for it). */
  private async sessionOf(inst: Instance, ms = 5_000): Promise<string | null> {
    const until = Date.now() + ms;
    while (!inst.session && inst.active && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    return inst.session;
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

  /**
   * The page lays out at the panel's size. `again`: another client cleared the page's size, which Chrome applies to
   * the whole page while it still counts Atelier's as set: the same size again would change nothing, so Atelier
   * clears its own first.
   */
  private async applySize(inst: Instance, again = false): Promise<void> {
    if (!inst.session) return;
    const { width, height, dpr } = inst.size;
    if (again)
      await inst.cdp.send('Emulation.clearDeviceMetricsOverride', {}, inst.session).catch(() => undefined);
    await inst.cdp
      .send(
        'Emulation.setDeviceMetricsOverride',
        { width, height, deviceScaleFactor: dpr, mobile: false },
        inst.session,
      )
      .catch(() => undefined);
  }

  /** Restarts the screencast shortly (once for a burst of calls): its first frame shows the page as it is now. */
  private recast(inst: Instance): void {
    if (inst.recast) clearTimeout(inst.recast);
    inst.recast = setTimeout(() => {
      inst.recast = null;
      if (!inst.session || inst.viewers.size === 0 || this.instances.get(inst.terminalId) !== inst) return;
      void inst.cdp
        .send('Page.stopScreencast', {}, inst.session)
        .catch(() => undefined)
        .then(() => this.startCast(inst));
    }, RECAST_MS);
  }

  private async startCast(inst: Instance): Promise<void> {
    if (!inst.session) return;
    const { width, height, dpr } = inst.size;
    inst.png = [...inst.viewers.keys()].every(isLocalView);
    await inst.cdp
      .send(
        'Page.startScreencast',
        {
          ...(inst.png ? { format: 'png' } : { format: 'jpeg', quality: FRAME_QUALITY }),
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
    // The page changed size (the panel, or Claude's tools): Chrome may keep sending the old picture with the new
    // size, and a still page sends nothing more. A fresh screencast captures it as it is now.
    const size = `${f.metadata.deviceWidth}x${f.metadata.deviceHeight}`;
    if (inst.frameSize && size !== inst.frameSize) this.recast(inst);
    inst.frameSize = size;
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
        ...(inst.png ? { png: true } : {}),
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
    } else if (first || (inst.png && !isLocalView(viewId))) await this.startCast(inst); // a remote view: JPEG
    return { ok: true, ...this.state(inst) };
  }

  closeView(terminalId: string, viewId: string): void {
    const inst = this.instances.get(terminalId);
    if (!inst || !inst.viewers.delete(viewId)) return;
    if (inst.viewers.size === 0) {
      this.watch(inst, false);
      if (inst.session) void inst.cdp.send('Page.stopScreencast', {}, inst.session).catch(() => undefined);
      inst.pendingAck = null;
    } else {
      this.drawn(terminalId, viewId);
      // The last remote view left: back to lossless frames.
      if (!inst.png && [...inst.viewers.keys()].every(isLocalView)) void this.startCast(inst);
    }
  }

  /** A view went away (a window reloaded, a remote client left): it watches nothing any more. */
  dropView(viewId: string): void {
    for (const inst of this.instances.values()) this.closeView(inst.terminalId, viewId);
  }

  async command(terminalId: string, c: BrowserCommand): Promise<void> {
    if (!c || typeof c !== 'object') return;
    // Typed right after the panel opened: the browser may still be starting, its tab attaching.
    const inst =
      this.instances.get(terminalId) ?? (await this.starting.get(terminalId)?.catch(() => undefined));
    if (!inst) return;
    const s = await this.sessionOf(inst);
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
    const ep = this.endpoints.get(terminalId);
    this.endpoints.delete(terminalId);
    void ep?.then(
      (e) => {
        for (const ws of e.wss.clients) ws.terminate();
        e.wss.close();
        e.server.close();
      },
      () => undefined,
    );
    if (!inst) return;
    this.instances.delete(terminalId);
    this.watch(inst, false);
    inst.cdp.close();
    inst.proc.kill();
  }

  /** The terminal is gone for good: its browser profile too. */
  forget(terminalId: string): void {
    this.stop(terminalId);
    const profile = join(this.deps.dir, terminalId.replace(/[^\w-]/g, '_'));
    // The browser may hold its files a moment after it was killed.
    setTimeout(
      () => rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }),
      1500,
    ).unref?.();
  }

  stopAll(): void {
    for (const id of new Set([...this.instances.keys(), ...this.endpoints.keys(), ...this.starting.keys()]))
      this.stop(id);
  }
}

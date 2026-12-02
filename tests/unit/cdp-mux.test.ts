import { describe, expect, it } from 'vitest';
import type { CdpTransport } from '../../src/host/browser/cdp';
import { CdpMux } from '../../src/host/browser/CdpMux';

type Msg = {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: unknown;
  error?: { message: string };
};

/** The browser's side of the pipe: what it got, and a way to answer or send events. */
function fakeBrowser() {
  const got: Msg[] = [];
  let onMessage: (t: string) => void = () => undefined;
  let onClose: () => void = () => undefined;
  let open = true;
  const transport: CdpTransport = {
    send: (t) => void got.push(JSON.parse(t) as Msg),
    onMessage: (l) => void (onMessage = l),
    onClose: (l) => void (onClose = l),
    close: () => ((open = false), onClose()),
    get open() {
      return open;
    },
  };
  return {
    transport,
    got,
    last: () => got[got.length - 1]!,
    say: (m: Msg) => onMessage(JSON.stringify(m)),
    die: () => ((open = false), onClose()),
  };
}

function client(mux: CdpMux) {
  const t = mux.client();
  const seen: Msg[] = [];
  let closed = false;
  t.onMessage((s) => seen.push(JSON.parse(s) as Msg));
  t.onClose(() => (closed = true));
  return { t, seen, send: (m: Msg) => t.send(JSON.stringify(m)), closed: () => closed };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('CdpMux', () => {
  it("renumbers each client's commands and answers each its own", () => {
    const b = fakeBrowser();
    const mux = new CdpMux(b.transport);
    const a = client(mux);
    const c = client(mux);
    a.send({ id: 1, method: 'Browser.getVersion' });
    c.send({ id: 1, method: 'Browser.getVersion' });
    const [toA, toC] = b.got;
    expect(toA!.id).not.toBe(toC!.id);
    b.say({ id: toC!.id, result: { product: 'c' } });
    b.say({ id: toA!.id, result: { product: 'a' } });
    expect(a.seen).toEqual([{ id: 1, result: { product: 'a' } }]);
    expect(c.seen).toEqual([{ id: 1, result: { product: 'c' } }]);
  });

  it('keeps a session to the client that attached it', () => {
    const b = fakeBrowser();
    const mux = new CdpMux(b.transport);
    const a = client(mux);
    const c = client(mux);
    a.send({ id: 7, method: 'Target.attachToTarget', params: { targetId: 'T1', flatten: true } });
    const up = b.last();
    b.say({ method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { targetId: 'T1' } } });
    b.say({ id: up.id, result: { sessionId: 'S1' } });
    expect(a.seen.map((m) => m.method ?? m.id)).toEqual(['Target.attachedToTarget', 7]);
    expect(c.seen).toEqual([]);
    // Its events go to it alone; the other client may not use it.
    b.say({ method: 'Page.screencastFrame', sessionId: 'S1', params: {} });
    expect(a.seen.at(-1)!.method).toBe('Page.screencastFrame');
    expect(c.seen).toEqual([]);
    c.send({ id: 3, method: 'Page.navigate', sessionId: 'S1', params: { url: 'https://x' } });
    expect(c.seen[0]!.error).toBeTruthy();
    expect(b.got.some((m) => m.method === 'Page.navigate')).toBe(false);
  });

  it('refuses to close the browser', () => {
    const b = fakeBrowser();
    const mux = new CdpMux(b.transport);
    const a = client(mux);
    a.send({ id: 1, method: 'Browser.close' });
    expect(b.got).toEqual([]);
    expect(a.seen[0]!.error!.message).toMatch(/not allowed/);
  });

  it('turns discovery on once, and tells a later client about the targets there are', async () => {
    const b = fakeBrowser();
    const mux = new CdpMux(b.transport);
    const a = client(mux);
    const c = client(mux);
    a.send({ id: 1, method: 'Target.setDiscoverTargets', params: { discover: true } });
    expect(b.last().method).toBe('Target.setDiscoverTargets');
    b.say({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'T1', type: 'page' } } });
    b.say({ id: b.last().id, result: {} });
    expect(a.seen.map((m) => m.method ?? m.id)).toEqual(['Target.targetCreated', 1]);
    expect(c.seen).toEqual([]); // not discovering
    c.send({ id: 5, method: 'Target.setDiscoverTargets', params: { discover: true } });
    // The browser already discovers: the mux asks for the targets instead.
    expect(b.last().method).toBe('Target.getTargets');
    b.say({ id: b.last().id, result: { targetInfos: [{ targetId: 'T1', type: 'page' }] } });
    await tick();
    expect(c.seen.map((m) => m.method ?? m.id)).toEqual(['Target.targetCreated', 5]);
    b.say({ method: 'Target.targetDestroyed', params: { targetId: 'T1' } });
    expect(a.seen.at(-1)!.method).toBe('Target.targetDestroyed');
    expect(c.seen.at(-1)!.method).toBe('Target.targetDestroyed');
  });

  it('gives auto-attached sessions to the client that asked, and undoes it when that client leaves', () => {
    const b = fakeBrowser();
    const mux = new CdpMux(b.transport);
    const atelier = client(mux);
    const mcp = client(mux);
    mcp.send({
      id: 1,
      method: 'Target.setAutoAttach',
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    });
    b.say({ id: b.last().id, result: {} });
    b.say({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'S9', targetInfo: { targetId: 'T9' }, waitingForDebugger: true },
    });
    expect(mcp.seen.at(-1)!.method).toBe('Target.attachedToTarget');
    expect(atelier.seen).toEqual([]);
    // A worker inside that page: also the MCP client's.
    b.say({
      method: 'Target.attachedToTarget',
      sessionId: 'S9',
      params: { sessionId: 'S10', targetInfo: { targetId: 'W1' } },
    });
    b.say({ method: 'Runtime.consoleAPICalled', sessionId: 'S10', params: {} });
    expect(mcp.seen.at(-1)!.method).toBe('Runtime.consoleAPICalled');
    b.got.length = 0;
    mcp.t.close();
    expect(mcp.closed()).toBe(true);
    const sent = b.got.map((m) => `${m.method} ${JSON.stringify(m.params)}`);
    expect(sent).toContain('Target.detachFromTarget {"sessionId":"S9"}');
    expect(sent).toContain('Target.detachFromTarget {"sessionId":"S10"}');
    expect(sent).toContain('Target.setAutoAttach {"autoAttach":false,"waitForDebuggerOnStart":false}');
    expect(atelier.closed()).toBe(false);
  });

  it('closes every client when the browser goes', () => {
    const b = fakeBrowser();
    const mux = new CdpMux(b.transport);
    const a = client(mux);
    b.die();
    expect(a.closed()).toBe(true);
    expect(mux.size).toBe(0);
  });

  describe('page size', () => {
    /** A client of its own (`shows`: Atelier) whose commands the browser answers at once. */
    function answered(b: ReturnType<typeof fakeBrowser>, mux: CdpMux, shows = false) {
      const t = mux.client({ shows });
      let id = 0;
      return (method: string) => {
        t.send(JSON.stringify({ id: ++id, method, sessionId: 'S1', params: {} }));
        b.say({ id: b.last().id, result: {} });
      };
    }
    /** Owns S1 for every client the test makes, so their commands on it go through. */
    function mux() {
      const b = fakeBrowser();
      const m = new CdpMux(b.transport);
      (m as unknown as { owners: Map<string, Set<unknown>> }).owners.set('S1', {
        has: () => true,
        delete: () => false,
        get size() {
          return 1;
        },
      } as unknown as Set<unknown>);
      const released: number[] = [];
      const set: number[] = [];
      m.onSize((r) => (r ? released : set).push(Date.now()));
      return { b, m, released, set };
    }
    const settle = () => new Promise((r) => setTimeout(r, 350));

    it('tells whoever shows the page when another client sets a size, and when it drops it', async () => {
      const { b, m, released, set } = mux();
      const claude = answered(b, m);
      claude('Emulation.setDeviceMetricsOverride');
      expect(set).toHaveLength(1);
      claude('Emulation.clearDeviceMetricsOverride');
      expect(released).toHaveLength(0);
      await settle();
      expect(released).toHaveLength(1);
    });

    it('not when it clears to set another right away, nor for a clear without a size, nor for its own', async () => {
      const { b, m, released, set } = mux();
      const claude = answered(b, m);
      const atelier = answered(b, m, true);
      claude('Emulation.setDeviceMetricsOverride');
      claude('Emulation.clearDeviceMetricsOverride');
      claude('Emulation.setDeviceMetricsOverride');
      answered(b, m)('Emulation.clearDeviceMetricsOverride');
      atelier('Emulation.setDeviceMetricsOverride');
      atelier('Emulation.clearDeviceMetricsOverride');
      await settle();
      expect(released).toHaveLength(0);
      expect(set).toHaveLength(2); // Claude's two sizes, not Atelier's
    });

    it('when a client that held a size leaves', async () => {
      const { b, m, released } = mux();
      const t = m.client();
      t.send(
        JSON.stringify({ id: 1, method: 'Emulation.setDeviceMetricsOverride', sessionId: 'S1', params: {} }),
      );
      b.say({ id: b.last().id, result: {} });
      t.close();
      await tick();
      expect(released).toHaveLength(1);
    });
  });
});

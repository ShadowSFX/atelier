import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { AttachRequest, PtyFrame } from '@shared/ipc';

vi.mock('../../src/host/log', () => ({ log: { warn() {}, error() {}, info() {} } }));
const { TerminalHub } = await import('../../src/host/terminals/TerminalHub');

class FakePtys extends EventEmitter {
  sink: (id: string, d: string) => boolean = () => false;
  written: string[] = [];
  spawned: { cols: number; rows: number; env?: Record<string, string> }[] = [];
  killed: string[] = [];
  setSink(s: (id: string, d: string) => boolean) {
    this.sink = s;
  }
  async spawn(req: { cols: number; rows: number; env?: Record<string, string> }) {
    this.spawned.push(req);
    return { ok: true as const, pid: 1, kind: 'pwsh' as const, cwd: 'C:\\p', cwdFallback: false };
  }
  write(_id: string, d: string) {
    this.written.push(d);
    return true;
  }
  kill(id: string) {
    this.killed.push(id);
  }
  resize() {}
  ack() {}
  setBacklog() {}
  resetAcks() {}
  /** The shell printed something (after batching). */
  out(id: string, d: string) {
    return this.sink(id, d);
  }
}

function setup(opts: { snapshot?: string; claudeState?: string | null; now?: () => number } = {}) {
  const ptys = new FakePtys();
  const events: [string, unknown[]][] = [];
  const snapshots = new Map<string, string>(opts.snapshot ? [['t1', opts.snapshot]] : []);
  const delivery = {
    claudeState: vi.fn(() => opts.claudeState ?? null),
    shellPrompt: vi.fn(),
    userInput: vi.fn(),
  };
  const hub = new TerminalHub({
    ptys: ptys as never,
    delivery: delivery as never,
    snapshots: {
      read: (id: string) => snapshots.get(id) ?? null,
      write: (id: string, d: string) => void snapshots.set(id, d),
    } as never,
    emit: ((c: string, ...a: unknown[]) => events.push([c, a])) as never,
    lang: () => 'en',
    defaultProfile: () => '',
    scrollback: () => 1000,
    onCwd: (id: string, path: string) => void events.push(['terminal:cwd', [id, path]]),
    onClaudeEnded: (id: string) => void events.push(['claude:ended', [id]]),
    prepareResume: async () => ({ attach: null, fresh: false }),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const frames: PtyFrame[] = [];
  let listener: (e: { data: unknown }) => void = () => {};
  hub.attachPort({
    postMessage: (m: unknown) => void frames.push(m as PtyFrame),
    on: (_e: 'message', l: (e: { data: unknown }) => void) => (listener = l),
    start() {},
    close() {},
  });
  const send = (f: PtyFrame) => listener({ data: f });
  return { hub, ptys, events, snapshots, delivery, frames, send };
}

const req = (over: Partial<AttachRequest> = {}): AttachRequest => ({
  terminalId: 't1',
  projectId: 'p1',
  name: 'api',
  profileId: 'pwsh',
  cwd: 'C:\\p',
  cols: 80,
  rows: 24,
  ...over,
});
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('TerminalHub', () => {
  it('starts a terminal under its restored snapshot and reports it running', async () => {
    const { hub, ptys, events } = setup({ snapshot: 'old output here' });
    const r = await hub.attach(req());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.screen).toContain('old output here');
    expect(r.screen).toContain('restored');
    await tick();
    expect(ptys.spawned[0]).toMatchObject({ cols: 80, rows: 24 });
    const states = events
      .filter(([c]) => c === 'terminal:state')
      .map(([, a]) => (a[0] as { status: string }).status);
    expect(states).toEqual(['starting', 'running']);
  });

  it('numbers output so a view attaching mid-stream skips what its screen already has', async () => {
    const { hub, ptys, frames } = setup();
    await hub.attach(req());
    await tick();
    expect(ptys.out('t1', 'hello ')).toBe(true);
    expect(ptys.out('t1', 'world')).toBe(true);
    const data = frames.filter((f) => f.t === 'data') as Extract<PtyFrame, { t: 'data' }>[];
    expect(data.map((f) => f.s)).toEqual([6, 11]);
    // A second attach (a reloaded window) gets a screen with everything up to the last frame.
    const again = await hub.attach(req());
    if (!again.ok) throw new Error('attach failed');
    expect(again.seq).toBe(11);
    expect(again.screen).toContain('hello world');
    expect(ptys.spawned).toHaveLength(1); // the shell kept running
  });

  it("doesn't send output to a view that hasn't attached the terminal (after a reload)", async () => {
    const { hub, ptys } = setup();
    await hub.attach(req());
    await tick();
    hub.attachPort({ postMessage() {}, on: () => undefined, start() {}, close() {} });
    expect(ptys.out('t1', 'unseen')).toBe(false);
    expect(await hub.text('t1', 10)).toContain('unseen');
  });

  it('reports the working directory and the end of a Claude session from the output', async () => {
    const { hub, ptys, events, delivery } = setup({ claudeState: 'idle' });
    await hub.attach(req());
    await tick();
    ptys.out('t1', '\x1b]7;file://' + (await import('node:os')).hostname() + '/C:/work/api\x07');
    ptys.out('t1', '\x1b]133;A\x07');
    await hub.text('t1', 1); // parsed
    expect(events.find(([c]) => c === 'terminal:cwd')?.[1]).toEqual(['t1', 'C:\\work\\api']);
    expect(delivery.shellPrompt).toHaveBeenCalledWith('t1');
    expect(events.some(([c, a]) => c === 'claude:ended' && a[0] === 't1')).toBe(true);
  });

  it('types the resume command once the shell shows its prompt', async () => {
    const { hub, ptys } = setup();
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    await hub.attach(req({ claude: { sessionId: id, codeMode: true, active: true } }));
    await tick();
    expect(ptys.spawned[0]!.env).toEqual({ CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' });
    ptys.out('t1', 'PS> \x1b]133;B\x07');
    await hub.text('t1', 1);
    await tick();
    expect(ptys.written).toEqual([`claude --resume ${id}\r`]);
  });

  it('reports a long command that ended, with what was typed', async () => {
    let now = 1_000;
    const { hub, ptys, events, send } = setup({ now: () => now });
    await hub.attach(req());
    await tick();
    ptys.out('t1', 'PS> \x1b]133;B\x07');
    await hub.text('t1', 1);
    ptys.out('t1', 'npm test');
    await hub.text('t1', 1);
    send({ t: 'input', id: 't1', d: '\r' });
    now += 12_000;
    ptys.out('t1', '\r\nfailed\r\n\x1b]133;D;1\x07');
    await hub.text('t1', 1);
    const intent = events.find(([c]) => c === 'notify:intent')?.[1][0];
    expect(intent).toEqual({
      terminalId: 't1',
      kind: 'command',
      code: 1,
      elapsedMs: 12_000,
      command: 'npm test',
    });
  });

  it('saves the screen when the terminal is closed', async () => {
    const { hub, ptys, snapshots } = setup();
    await hub.attach(req());
    await tick();
    ptys.out('t1', 'keep me');
    await hub.text('t1', 1);
    hub.kill('t1');
    expect(ptys.killed).toEqual(['t1']);
    expect(snapshots.get('t1')).toContain('keep me');
    expect(await hub.text('t1', 1)).toBeNull();
  });
});

import { hostname } from 'node:os';
import type { IMarker } from '@xterm/headless';
import { FLOW_HIGH_WATER, LAUNCH_FALLBACK_MS, SNAPSHOT_INTERVAL_MS } from '@shared/constants';
import { translate, type Lang } from '@shared/i18n';
import type {
  AttachRequest,
  AttachResult,
  ClaudeStatus,
  HostEmit,
  PtyFrame,
  TerminalState,
  TerminalStatus,
} from '@shared/ipc';
import { claudeCommand, claudeLaunchEnv } from '@shared/launchers';
import { isLocalOscHost, parseOsc7, shellPathToNative, type ShellKind } from '@shared/shell';
import type { Delivery } from '../hub/Delivery';
import { log } from '../log';
import type { PtyManager } from '../pty/PtyManager';
import type { SnapshotStore } from '../store/snapshots';
import { Screen } from './Screen';

/** The end of a MessageChannel a view's terminals use (Electron's MessagePortMain has this shape). */
export interface ViewPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (e: { data: unknown }) => void): unknown;
  start(): void;
  close(): void;
}

export interface TerminalHubDeps {
  ptys: PtyManager;
  delivery: Delivery;
  snapshots: SnapshotStore;
  emit: HostEmit;
  lang: () => Lang;
  defaultProfile: () => string;
  scrollback: () => number;
  /** The shell reported its working directory (OSC 7). */
  onCwd: (terminalId: string, path: string) => void;
  /** The shell's prompt came back after a Claude session: it ended. */
  onClaudeEnded: (terminalId: string) => void;
  /** A view's browser frames (mouse, keyboard, drawn): the terminal's browser handles them. */
  browserFrame?: (viewId: string, f: Extract<PtyFrame, { t: 'binput' | 'bdrawn' }>) => void;
  /** A view left (a reloaded window, a remote client gone). */
  viewGone?: (viewId: string) => void;
  /** A terminal closed on the host. */
  terminalClosed?: (terminalId: string) => void;
  /** Before resuming a Claude session (see 'claude:prepare-resume'). */
  prepareResume: (sessionId: string) => Promise<{ attach: string | null; fresh: boolean }>;
  now?: () => number;
}

/** A view that falls this long above FLOW_HIGH_WATER, while others watch the terminal too, stops holding it back. */
export const STALE_AFTER_MS = 2_000;

/** One window or remote client attached to the host. */
interface View {
  id: string;
  port: ViewPort;
  /** The terminals it attached. */
  terms: Map<string, ViewTerm>;
}

interface ViewTerm {
  /** Characters sent and not acknowledged yet. */
  unacked: number;
  /** Since when it has been above FLOW_HIGH_WATER (null: it isn't). */
  over: number | null;
  /** The size its pane would like. */
  desired: { cols: number; rows: number } | null;
  /** Fell behind: not sent output until it attaches again. */
  stale: boolean;
}

interface Term {
  id: string;
  projectId: string;
  name: string;
  screen: Screen;
  /** Characters of output so far (the sequence number of the last chunk). */
  seq: number;
  /** Characters the host's screen has not parsed yet. */
  backlog: number;
  /** The view that sets the size (the last one that typed); null: none yet. */
  owner: string | null;
  status: TerminalStatus;
  rev: number;
  exitCode?: number;
  error?: string;
  kind: ShellKind;
  distro?: string;
  dirty: boolean;
  /** Counts starts, so an await in one can tell that a newer one (restart) overtook it. */
  gen: number;
  /** A launcher's command (`claude --resume …`), typed once the new shell shows its prompt (OSC 133;B). */
  pendingRun: string | null;
  runTimer: NodeJS.Timeout | null;
  /** The current shell has shown its prompt (OSC 133;B) at least once. */
  promptSeen: boolean;
  /** The launch command was typed: the next shell prompt (OSC 133;A) means it ended. */
  launched: boolean;
  /** End of the last prompt: the command the user types starts here. */
  promptEnd: { marker: IMarker; x: number } | null;
  /** The running command (Enter or OSC 133;C to 133;D); interactive: it used the alternate screen. */
  command: { start: number; interactive: boolean; interrupted: boolean } | null;
}

/**
 * Every terminal's live side on the host: its shell (through PtyManager), its screen (headless xterm), and what its
 * output means (OSC 133 prompt marks, OSC 7 directory, Claude sessions ending, long commands, bells). Views attach to
 * a terminal and get its screen, then its output with sequence numbers. Everything that has an effect happens here,
 * once, whatever the number of views.
 */
export class TerminalHub {
  private readonly terms = new Map<string, Term>();
  private readonly views = new Map<string, View>();
  /** Last time each terminal was seen with a Claude session (a long "command" that was Claude is not news). */
  private readonly claudeAt = new Map<string, number>();
  private readonly timer: NodeJS.Timeout;
  private readonly now: () => number;

  constructor(private readonly deps: TerminalHubDeps) {
    this.now = deps.now ?? Date.now;
    deps.ptys.setSink((id, data) => this.output(id, data));
    deps.ptys.on('exit', (id, code) => this.exited(id, code));
    this.timer = setInterval(() => this.saveSnapshots(false), SNAPSHOT_INTERVAL_MS);
    this.timer.unref?.();
    this.staleTimer = setInterval(() => this.checkStale(), 500);
    this.staleTimer.unref?.();
  }

  private readonly staleTimer: NodeJS.Timeout;

  // ───────────── Views ─────────────

  /** This computer's window (re)loaded: it attaches the terminals it shows again. */
  attachPort(port: ViewPort): void {
    this.addView('local', port);
  }

  /** A view connects (a window, a remote client); one with the same id replaces it. Returns its removal. */
  addView(id: string, port: ViewPort): () => void {
    this.removeView(id);
    const view: View = { id, port, terms: new Map() };
    this.views.set(id, view);
    port.on('message', (e) => this.onFrame(view, e.data as PtyFrame));
    port.start();
    return () => {
      if (this.views.get(id) === view) this.removeView(id);
    };
  }

  removeView(id: string): void {
    const view = this.views.get(id);
    if (!view) return;
    this.views.delete(id);
    this.deps.viewGone?.(id);
    try {
      view.port.close();
    } catch {
      /* already closed */
    }
    for (const termId of view.terms.keys()) {
      const t = this.terms.get(termId);
      if (!t) continue;
      if (t.owner === id) t.owner = null;
      this.updateLoad(t);
    }
  }

  private post(view: View, frame: PtyFrame): boolean {
    try {
      view.port.postMessage(frame);
      return true;
    } catch {
      return false;
    }
  }

  /** The views showing a terminal (and not left behind). */
  private *viewers(t: Term): Generator<[View, ViewTerm]> {
    for (const view of this.views.values()) {
      const vt = view.terms.get(t.id);
      if (vt && !vt.stale) yield [view, vt];
    }
  }

  /** Sends a frame to one view (the terminal's browser to those showing it). */
  postTo(viewId: string, frame: PtyFrame): void {
    const view = this.views.get(viewId);
    if (view) this.post(view, frame);
  }

  private onFrame(view: View, f: PtyFrame): void {
    if (f?.t === 'binput' || f?.t === 'bdrawn') return this.deps.browserFrame?.(view.id, f);
    const t = this.terms.get(f.id);
    const vt = view.terms.get(f.id);
    if (!t || !vt) return;
    switch (f.t) {
      case 'input':
        if (typeof f.d !== 'string') break;
        // Typing takes the size: the terminal follows this view's pane from now on.
        if (t.owner !== view.id) {
          t.owner = view.id;
          if (vt.desired) this.setSize(t, vt.desired.cols, vt.desired.rows, true);
        }
        this.input(t, f.d);
        break;
      case 'resize':
        if (f.cols >= 2 && f.rows >= 1) {
          vt.desired = { cols: f.cols | 0, rows: f.rows | 0 };
          if (t.owner === view.id || t.owner === null) {
            t.owner = view.id;
            this.setSize(t, vt.desired.cols, vt.desired.rows, false);
          }
        }
        break;
      case 'ack':
        vt.unacked = Math.max(0, vt.unacked - (Number(f.n) || 0));
        if (vt.unacked < FLOW_HIGH_WATER) vt.over = null;
        this.updateLoad(t);
        break;
    }
  }

  /** Resizes the shell and the screen; the other views are told (they show it at that size). */
  private setSize(t: Term, cols: number, rows: number, tellOwner: boolean): void {
    const changed = cols !== t.screen.cols || rows !== t.screen.rows;
    t.screen.resize(cols, rows);
    this.deps.ptys.resize(t.id, cols, rows);
    if (!changed && !tellOwner) return;
    for (const [view] of this.viewers(t)) {
      const own = view.id === t.owner;
      if (own && !tellOwner) continue;
      this.post(view, { t: 'size', id: t.id, cols: t.screen.cols, rows: t.screen.rows, own });
    }
  }

  /** The shell waits for the slowest reader: the host's screen or a view. */
  private updateLoad(t: Term): void {
    let load = t.backlog;
    for (const [, vt] of this.viewers(t)) load = Math.max(load, vt.unacked);
    this.deps.ptys.setLoad(t.id, load);
  }

  /**
   * A view that stays far behind while others watch the same terminal (a slow connection) no longer holds the
   * shell back: it is told it is stale and attaches again, getting the screen as it is by then.
   */
  private checkStale(): void {
    const now = this.now();
    for (const t of this.terms.values()) {
      const viewers = [...this.viewers(t)];
      if (viewers.length < 2) continue;
      for (const [view, vt] of viewers) {
        if (vt.unacked <= FLOW_HIGH_WATER) continue;
        vt.over ??= now;
        if (now - vt.over < STALE_AFTER_MS) continue;
        vt.stale = true;
        vt.unacked = 0;
        this.post(view, { t: 'stale', id: t.id });
        this.updateLoad(t);
      }
    }
  }

  // ───────────── Attach / start ─────────────

  async attach(req: AttachRequest, viewId = 'local'): Promise<AttachResult> {
    if (typeof req?.terminalId !== 'string' || !req.terminalId)
      return { ok: false, error: 'invalid request' };
    const view = this.views.get(viewId);
    if (!view) return { ok: false, error: 'not connected' };
    let t = this.terms.get(req.terminalId);
    const fresh = !t;
    if (!t) {
      t = this.create(req);
      this.terms.set(t.id, t);
    }
    t.name = req.name;
    t.projectId = req.projectId;
    const desired = { cols: Math.max(2, req.cols | 0), rows: Math.max(1, req.rows | 0) };
    // The first view (or the one that sets the size already) sizes the terminal; others show it at its size.
    if (t.owner === null || t.owner === viewId || !this.views.has(t.owner)) {
      t.owner = viewId;
      t.screen.resize(desired.cols, desired.rows);
      if (!fresh) this.deps.ptys.resize(t.id, desired.cols, desired.rows);
    }
    if (fresh) {
      this.restoreSnapshot(t);
      void this.start(t, req);
    } else if (req.restart || t.status === 'exited' || t.status === 'failed') {
      if (req.restart) {
        this.inject(t, this.resetSequence(t));
        void this.start(t, req);
      }
    }
    // From now on the view is sent the output; what came before is in the screen it gets.
    view.terms.set(t.id, { unacked: 0, over: null, desired, stale: false });
    this.updateLoad(t);
    const seq = t.seq;
    await t.screen.settle();
    return {
      ok: true,
      screen: t.screen.serializeForAttach(this.deps.scrollback()),
      seq,
      cols: t.screen.cols,
      rows: t.screen.rows,
      own: t.owner === viewId,
      state: this.state(t),
    };
  }

  private create(req: AttachRequest): Term {
    const screen = new Screen(req.cols, req.rows, this.deps.scrollback(), (n) => {
      const t = this.terms.get(req.terminalId);
      if (!t) return;
      t.backlog = n;
      this.updateLoad(t);
    });
    const t: Term = {
      id: req.terminalId,
      projectId: req.projectId,
      name: req.name,
      screen,
      seq: 0,
      backlog: 0,
      owner: null,
      status: 'starting',
      rev: 0,
      kind: 'other',
      dirty: false,
      gen: 0,
      pendingRun: null,
      runTimer: null,
      promptSeen: false,
      launched: false,
      promptEnd: null,
      command: null,
    };
    this.registerIntegration(t);
    return t;
  }

  /** The last snapshot above the new shell, then the screen the way a new shell expects it. */
  private restoreSnapshot(t: Term): void {
    const snapshot = this.deps.snapshots.read(t.id);
    if (!snapshot) return;
    const rule = `\r\n\x1b[2m── ${translate(this.deps.lang(), 'term.restored')} ──\x1b[0m\r\n`;
    this.inject(t, snapshot + rule + this.resetSequence(t));
  }

  /**
   * Leaves the screen the way a new shell expects it: ConPTY 1.23 (useConptyDll) neither clears nor homes the cursor
   * when it starts, it assumes a blank screen with the cursor at (1,1) and later places text with absolute positions.
   * The screen's rows scroll into the scrollback (line feeds from the last row, the same in every xterm whatever its
   * options), then the cursor goes home.
   */
  private resetSequence(t: Term): string {
    return `\x1b[0m\x1b[${t.screen.rows};1H` + '\n'.repeat(t.screen.rows) + '\x1b[H';
  }

  private async start(t: Term, req: AttachRequest): Promise<void> {
    const gen = ++t.gen;
    if (t.runTimer) clearTimeout(t.runTimer);
    t.runTimer = null;
    t.pendingRun = null;
    t.launched = false;
    t.promptSeen = false;
    t.command = null;
    this.setState(t, { status: 'starting', exitCode: undefined, error: undefined });
    const claude = req.claude?.active ? req.claude : null;
    // Alongside the shell's start: a session still running in Claude Code's background can't be resumed as is.
    // A session nobody typed into has nothing to resume (`claude --resume` would refuse it): a new one starts.
    const none = { attach: null, fresh: false };
    const prepared = claude?.sessionId
      ? this.deps.prepareResume(claude.sessionId).catch(() => none)
      : Promise.resolve(none);
    const r = await this.deps.ptys.spawn(
      {
        terminalId: t.id,
        projectId: t.projectId,
        profileId: req.profileId,
        cwd: req.cwd,
        cols: t.screen.cols,
        rows: t.screen.rows,
        ...(claude ? { env: claudeLaunchEnv(claude) } : {}),
      },
      this.deps.defaultProfile(),
    );
    // Closed meanwhile, or overtaken by a newer start (restart): that one reports.
    if (this.terms.get(t.id) !== t || gen !== t.gen || (!r.ok && r.error === 'cancelled')) return;
    if (!r.ok) {
      this.inject(
        t,
        `\r\n\x1b[31m${translate(this.deps.lang(), 'term.spawnFailed', t.name, r.error)}\x1b[0m\r\n`,
      );
      this.setState(t, { status: 'failed', error: r.error });
      return;
    }
    t.kind = r.kind;
    t.distro = r.distro;
    this.setState(t, {
      status: 'running',
      kind: r.kind,
      distro: r.distro,
      ...(r.cwdFallback ? { cwdFallback: req.cwd } : {}),
    });
    if (!claude) return;
    const { attach, fresh } = await prepared;
    if (this.terms.get(t.id) !== t || gen !== t.gen) return; // closed or restarted meanwhile
    // WSL runs its own Claude Code: Windows' background sessions and transcripts are not its own.
    const wsl = r.kind === 'wsl';
    t.pendingRun = claudeCommand(fresh && !wsl ? { sessionId: null } : claude, wsl ? null : attach);
    // The shell's prompt came while Claude Code was being asked: type it now. A shell without integration marks
    // never sends OSC 133;B: type it anyway once it has had time to start.
    t.runTimer = setTimeout(() => this.runPending(t), t.promptSeen ? 0 : LAUNCH_FALLBACK_MS);
  }

  /** Types the launcher's command into the shell, once, as if the user had typed it. */
  private runPending(t: Term): void {
    if (t.runTimer) clearTimeout(t.runTimer);
    t.runTimer = null;
    const cmd = t.pendingRun;
    t.pendingRun = null;
    if (!cmd || this.terms.get(t.id) !== t || t.status !== 'running') return;
    t.launched = true;
    this.input(t, cmd + '\r');
  }

  private setState(t: Term, patch: Partial<Omit<TerminalState, 'terminalId' | 'rev'>>): void {
    if (patch.status) t.status = patch.status;
    if ('exitCode' in patch) t.exitCode = patch.exitCode;
    if ('error' in patch) t.error = patch.error;
    t.rev++;
    this.deps.emit('terminal:state', {
      ...this.state(t),
      ...(patch.cwdFallback ? { cwdFallback: patch.cwdFallback } : {}),
    });
  }

  private state(t: Term): TerminalState {
    return {
      terminalId: t.id,
      rev: t.rev,
      status: t.status,
      ...(t.exitCode !== undefined ? { exitCode: t.exitCode } : {}),
      ...(t.error !== undefined ? { error: t.error } : {}),
      kind: t.kind,
      ...(t.distro ? { distro: t.distro } : {}),
    };
  }

  // ───────────── Output and input ─────────────

  /** A batch of the shell's output: the screen parses it, the views are sent it. */
  private output(id: string, data: string): void {
    const t = this.terms.get(id);
    if (t) this.push(t, data);
  }

  /** Output the host itself writes (a restored snapshot, a reset, a failure message): it reaches views the same way. */
  private inject(t: Term, data: string): void {
    this.push(t, data);
  }

  private push(t: Term, data: string): void {
    t.seq += data.length;
    t.dirty = true;
    t.screen.write(data);
    const frame: PtyFrame = { t: 'data', id: t.id, d: data, s: t.seq };
    for (const [view, vt] of this.viewers(t)) if (this.post(view, frame)) vt.unacked += data.length;
    this.updateLoad(t);
  }

  private input(t: Term, d: string): void {
    if (t.status !== 'running') return;
    this.deps.ptys.write(t.id, d);
    this.deps.delivery.userInput(t.id, d);
    // PowerShell marks no command start (OSC 133;C): Enter on the prompt starts it.
    if (!t.command && t.promptEnd && d.includes('\r')) this.startCommand(t);
    else if (t.command && d.includes('\x03')) t.command.interrupted = true;
  }

  private exited(id: string, code: number): void {
    const t = this.terms.get(id);
    if (!t) return;
    if (t.runTimer) clearTimeout(t.runTimer);
    t.runTimer = null;
    const l = this.deps.lang();
    this.inject(
      t,
      `\r\n\x1b[2m${translate(l, 'term.exited', code)} ${translate(l, 'term.restartHint')}\x1b[0m\r\n`,
    );
    for (const [view] of this.viewers(t)) this.post(view, { t: 'exit', id, code });
    this.setState(t, { status: 'exited', exitCode: code });
    this.saveSnapshot(t);
  }

  // ───────────── Shell integration (OSC 133 marks, OSC 7 directory) ─────────────

  private registerIntegration(t: Term): void {
    const term = t.screen.term;
    term.parser.registerOscHandler(133, (data) => {
      const [kind, arg] = data.split(';');
      if (kind === 'A') {
        const hadClaude = this.deps.delivery.claudeState(t.id) !== null;
        if (hadClaude) this.deps.delivery.shellPrompt(t.id);
        // The shell is back after Claude (exit, crash, or `claude` not found): don't resume it on the next start.
        if (hadClaude || t.launched) {
          t.launched = false;
          this.deps.onClaudeEnded(t.id);
        }
      } else if (kind === 'B') {
        t.promptEnd?.marker.dispose();
        const marker = term.registerMarker(0);
        t.promptEnd = marker ? { marker, x: term.buffer.active.cursorX } : null;
        t.command = null;
        t.promptSeen = true;
        // The new shell is ready for input. Later, so the shell has handled this prompt before the keys arrive.
        if (t.pendingRun) {
          if (t.runTimer) clearTimeout(t.runTimer);
          t.runTimer = setTimeout(() => this.runPending(t), 0);
        }
      } else if (kind === 'C') {
        if (!t.command) this.startCommand(t);
      } else if (kind === 'D') {
        const code = parseInt(arg ?? '', 10);
        this.commandEnded(t, Number.isNaN(code) ? 0 : code);
      }
      return true;
    });
    term.parser.registerOscHandler(7, (data) => {
      const osc = parseOsc7(data);
      if (osc && isLocalOscHost(osc.host, hostname())) {
        this.deps.onCwd(t.id, shellPathToNative(osc.path, t.kind, process.platform, t.distro));
      }
      return true;
    });
    term.buffer.onBufferChange((b) => {
      if (b.type === 'alternate' && t.command) t.command.interactive = true;
    });
    term.onBell(() => this.deps.emit('notify:intent', { terminalId: t.id, kind: 'bell' }));
  }

  private startCommand(t: Term): void {
    t.command = {
      start: this.now(),
      interactive: t.screen.term.buffer.active.type === 'alternate',
      interrupted: false,
    };
  }

  /**
   * A command ended (OSC 133;D). The views decide whether it ran long enough to notify; an interactive one (it took
   * over the screen, or it was a Claude session: those have their own notifications) or one the user interrupted
   * is not news.
   */
  private commandEnded(t: Term, code: number): void {
    const cmd = t.command;
    t.command = null;
    if (!cmd) return;
    const elapsedMs = this.now() - cmd.start;
    if (elapsedMs < 1000 || cmd.interactive || cmd.interrupted) return;
    if ((this.claudeAt.get(t.id) ?? -Infinity) >= cmd.start) return;
    const command = this.commandText(t);
    this.deps.emit('notify:intent', {
      terminalId: t.id,
      kind: 'command',
      code,
      elapsedMs,
      ...(command ? { command } : {}),
    });
  }

  /** What the user typed after the last prompt (wrapped rows joined), at most 80 characters. */
  private commandText(t: Term): string | undefined {
    const p = t.promptEnd;
    if (!p || p.marker.isDisposed || p.marker.line < 0) return undefined;
    const b = t.screen.term.buffer.normal;
    let text = b.getLine(p.marker.line)?.translateToString(true, p.x) ?? '';
    for (let i = p.marker.line + 1; i < b.length; i++) {
      const line = b.getLine(i);
      if (!line?.isWrapped) break;
      text += line.translateToString(true);
    }
    const chars = Array.from(text.trim());
    if (chars.length === 0) return undefined;
    return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : chars.join('');
  }

  /** Claude state reported by the hub: remembers when each terminal last had a session. */
  claudeStatus(s: ClaudeStatus): void {
    const before = this.claudeSeen.get(s.terminalId) ?? null;
    if (s.state || before) this.claudeAt.set(s.terminalId, this.now());
    this.claudeSeen.set(s.terminalId, s.state);
  }

  private readonly claudeSeen = new Map<string, string | null>();

  // ───────────── Text, snapshots, closing ─────────────

  /** Text of a terminal (read_output), null when it isn't open on the host. */
  async text(id: string, lines: number): Promise<string | null> {
    const t = this.terms.get(id);
    if (!t) return null;
    await t.screen.settle();
    return t.screen.text(lines);
  }

  private saveSnapshot(t: Term): void {
    t.dirty = false;
    try {
      this.deps.snapshots.write(t.id, t.screen.snapshot());
    } catch (err) {
      log.warn('snapshot write', t.id, err);
    }
  }

  /** Saves the snapshot of every terminal that printed something since its last save (all of them: `all`). */
  saveSnapshots(all: boolean): void {
    for (const t of this.terms.values()) if (all || t.dirty) this.saveSnapshot(t);
  }

  /** The terminal is closed (or stopped by a move): its screen is saved, then it is gone from the host. */
  kill(id: string): void {
    this.deps.ptys.kill(id);
    const t = this.terms.get(id);
    if (!t) return;
    t.gen++;
    if (t.runTimer) clearTimeout(t.runTimer);
    this.saveSnapshot(t);
    t.screen.dispose();
    this.terms.delete(id);
    for (const view of this.views.values()) view.terms.delete(id);
    this.deps.terminalClosed?.(id);
    this.claudeAt.delete(id);
    this.claudeSeen.delete(id);
  }

  /** Quitting: every screen is saved (the shells are killed by the host). */
  stop(): void {
    clearInterval(this.timer);
    clearInterval(this.staleTimer);
    this.saveSnapshots(true);
  }
}

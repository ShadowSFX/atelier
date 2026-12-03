import { mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Handlers, HostEmit, HostInvoke } from '@shared/ipc';
import type { Settings } from '@shared/settings';
import { liveUsage, type ClaudeUsage } from '@shared/usage';
import { isSessionId, parseWorkspace, type Workspace } from '@shared/workspace';
import { opsForClaudeEnded, opsForClaudeSession, opsForClaudeTitle, opsForCwd } from '@shared/workspaceSync';
import { claudeRunner, createResumePreparer, type ResumePlan } from './claude/background';
import { writeClaudeFiles, type ClaudeFiles } from './claude/integration';
import { claudeConfigDir, hasConversation, listClaudeSessions } from './claude/sessions';
import { UsageService } from './claude/usage';
import { Delivery } from './hub/Delivery';
import { HubServer } from './hub/HubServer';
import { startLibrary, type LibraryChannels } from './library/LibraryHost';
import type { LibraryService } from './library/LibraryService';
import type { Mover } from './library/move';
import { log } from './log';
import { ProfileRegistry, which } from './pty/profiles';
import { baseEnv, PtyManager } from './pty/PtyManager';
import { historyFile } from './shell/history';
import { installShellScripts } from './shell/integration';
import { StatsService } from './stats/StatsService';
import { JsonStore } from './store/JsonStore';
import { SnapshotStore } from './store/snapshots';
import { TerminalHub, type ViewPort } from './terminals/TerminalHub';
import { WorkspaceService } from './workspace/WorkspaceService';
import { FsService } from './fs/FsService';
import { BrowserService } from './browser/BrowserService';

export interface HostOptions {
  /** Where the host keeps its stores (workspace, snapshots, library, shell scripts, Claude files). */
  userData: string;
  /** The executable that runs the Claude agent scripts as node (ELECTRON_RUN_AS_NODE=1). */
  execPath: string;
  /** The app's root (the agent scripts are `<appPath>/out/main/agent-*.js`). */
  appPath: string;
  /** The settings the host acts on (shell profile, powerline prompt, Claude hub). */
  settings: () => Settings;
  lang: () => 'es' | 'en';
  /** Folders a move must never touch besides the host's own (the app's and data folders). */
  protectedPaths: () => string[];
  /** Memory used by the app's processes, in bytes. */
  appMemory?: () => number;
  /** Delivers a host event to the attached views. */
  emit: HostEmit;
  /** A view is attached (asking it for a terminal's text makes sense). */
  hasView: () => boolean;
  /** A terminal's shell exited or was killed. */
  onTerminalGone?: (terminalId: string) => void;
}

/**
 * Atelier's core: terminals, the Claude hub, the project library and the stores, with no Electron in it. The window
 * (and later remote clients) are views of it: they call `handlers` and receive its events.
 */
export class HostCore {
  readonly workspace: WorkspaceService;
  readonly snapshots: SnapshotStore;
  readonly usage: UsageService;
  readonly profiles: ProfileRegistry;
  readonly delivery: Delivery;
  readonly hub: HubServer;
  readonly ptys: PtyManager;
  readonly terminals: TerminalHub;
  readonly stats: StatsService;
  readonly handlers: Handlers<HostInvoke>;
  readonly fs: FsService;
  readonly browser: BrowserService;
  private hubReady = false;
  /** Quitting: shells dying now must not read as Claude sessions ending, and saves are ignored. */
  private frozen = false;
  private claudeExe: string | null | undefined;
  private claudeCheckedAt = 0;
  private prepareResumeFn: ((sessionId: string) => Promise<ResumePlan>) | null = null;

  private constructor(
    private readonly opts: HostOptions,
    readonly library: LibraryService,
    readonly mover: Mover,
    libraryHandlers: Handlers<LibraryChannels>,
    parts: {
      profiles: ProfileRegistry;
      workspace: WorkspaceService;
      snapshots: SnapshotStore;
      usage: UsageService;
      delivery: Delivery;
      hub: HubServer;
      ptys: PtyManager;
      terminals: TerminalHub;
      browser: BrowserService;
      stats: StatsService;
      hubReady: boolean;
    },
  ) {
    this.profiles = parts.profiles;
    this.workspace = parts.workspace;
    this.snapshots = parts.snapshots;
    this.usage = parts.usage;
    this.delivery = parts.delivery;
    this.hub = parts.hub;
    this.ptys = parts.ptys;
    this.terminals = parts.terminals;
    this.stats = parts.stats;
    this.hubReady = parts.hubReady;
    this.fs = new FsService(join(opts.userData, 'uploads'), () =>
      this.workspace.get().projects.map((p) => p.path),
    );
    this.browser = parts.browser;
    this.handlers = { ...this.coreHandlers(), ...libraryHandlers };
  }

  /** Claude Code's executable; not finding it is asked again after a while (the user may install it meanwhile). */
  findClaude(): string | null {
    if (
      this.claudeExe === undefined ||
      (this.claudeExe === null && Date.now() - this.claudeCheckedAt > 30_000)
    ) {
      this.claudeExe = which('claude');
      this.claudeCheckedAt = Date.now();
    }
    return this.claudeExe;
  }

  /** Views other than the window (remote clients) that get the host's events. */
  private readonly listeners = new Set<HostEmit>();

  /** Gets every host event (a remote client); returns the unsubscription. */
  subscribe(listener: HostEmit): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  static async start(given: HostOptions): Promise<HostCore> {
    const { userData } = given;
    // Every event goes to the window and to the other views (remote clients).
    // eslint-disable-next-line prefer-const
    let self: HostCore;
    const opts: HostOptions = {
      ...given,
      emit: (channel, ...args) => {
        given.emit(channel, ...args);
        for (const l of self?.listeners ?? []) l(channel, ...args);
      },
    };
    const workspace = new WorkspaceService(
      new JsonStore<Workspace>(join(userData, 'workspace.json'), parseWorkspace),
      opts.emit,
    );
    const snapshots = new SnapshotStore(join(userData, 'snapshots'));
    const usageStore = new JsonStore<ClaudeUsage | null>(join(userData, 'claude-usage.json'), (raw) =>
      liveUsage(raw, Date.now()),
    );
    const usage = new UsageService(usageStore, (u) => opts.emit('claude:usage', u));

    const scripts = installShellScripts(join(userData, 'shell'));
    let claudeFiles: ClaudeFiles | null = null;
    try {
      claudeFiles = writeClaudeFiles(join(userData, 'claude'), {
        exec: opts.execPath,
        hookScript: join(opts.appPath, 'out', 'main', 'agent-hook.js'),
        mcpScript: join(opts.appPath, 'out', 'main', 'agent-mcp.js'),
        statusScript: join(opts.appPath, 'out', 'main', 'agent-status.js'),
        browserScript: join(opts.appPath, 'out', 'main', 'agent-browser.js'),
      });
    } catch (err) {
      log.error('claude integration files', err);
    }

    // The services reference each other (the hub reads terminals, the PTYs need hub tokens): `self` is the host
    // once constructed, before any callback can run.
    const delivery = new Delivery({
      peersOf: (projectId) => {
        const project = workspace.get().projects.find((p) => p.id === projectId);
        if (!project) return [];
        return project.terminals
          .filter((t) => ptys.has(t.id))
          .map((t) => ({ id: t.id, name: t.name, color: t.color, cwd: t.lastCwd }));
      },
      write: (id, data) => ptys.write(id, data),
      onStatus: (s) => {
        terminals.claudeStatus(s);
        opts.emit('claude:status', s);
      },
      now: () => Date.now(),
    });

    const hub = new HubServer({
      delivery,
      readOutput: (terminalId, lines) => terminals.text(terminalId, lines),
      setTitle: (terminalId, title) => self.setTitle(terminalId, title),
      browserEndpoint: (terminalId) => self.browser.endpoint(terminalId),
      onSession: (terminalId, session) => self.recordSession(terminalId, session),
      onUsage: (u) => usage.update(u),
    });
    let hubReady = false;
    try {
      await hub.start();
      hubReady = true;
    } catch (err) {
      log.error('hub failed to start', err);
    }

    const profiles = new ProfileRegistry();
    void profiles.list(); // detect while the window loads
    const ptys = new PtyManager(profiles, scripts, {
      envFor: (terminalId, projectId, profile) => {
        const env: Record<string, string> = { ATELIER: '1' };
        // The project's own command history (the shell keeps the global one if its folder can't be made).
        const history = historyFile(userData, projectId, profile.kind);
        if (history) {
          try {
            mkdirSync(dirname(history), { recursive: true });
            env.ATELIER_HISTORY = history;
          } catch (err) {
            log.warn('history folder', err);
          }
        }
        if (!hubReady) return env;
        Object.assign(env, {
          ATELIER_HUB: hub.path,
          ATELIER_PROJECT: projectId,
          ATELIER_TERMINAL: terminalId,
          ATELIER_TOKEN: hub.issueToken(terminalId, projectId),
        });
        if (opts.settings().claudeHub && claudeFiles) {
          const wsl = profile.kind === 'wsl';
          env.ATELIER_CLAUDE_SETTINGS = wsl ? claudeFiles.settingsWsl : claudeFiles.settings;
          env.ATELIER_CLAUDE_MCP = wsl ? claudeFiles.mcpWsl : claudeFiles.mcp;
        }
        return env;
      },
      claudeExe: () => self.findClaude(),
      powerline: () => opts.settings().powerlinePrompt,
    });
    const terminals = new TerminalHub({
      ptys,
      delivery,
      snapshots,
      emit: opts.emit,
      lang: opts.lang,
      defaultProfile: () => opts.settings().defaultProfile,
      scrollback: () => opts.settings().scrollback,
      onCwd: (id, path) => workspace.learn((ws) => opsForCwd(ws, id, path)),
      onClaudeEnded: (id) => workspace.learn((ws) => opsForClaudeEnded(ws, id)),
      browserFrame: (viewId, f) =>
        f.t === 'binput' ? browser.input(f.id, f.ev) : browser.drawn(f.id, viewId),
      viewGone: (viewId) => browser.dropView(viewId),
      terminalClosed: (id) => browser.stop(id),
      prepareResume: (sessionId) => self.prepareResume(sessionId),
    });
    const browser = new BrowserService({
      dir: join(userData, 'browser'),
      headless: () => opts.settings().browserHeadless,
      post: (viewId, frame) => terminals.postTo(viewId, frame),
    });
    // A (re)started shell has no Claude session yet, whatever ran there before.
    ptys.on('spawned', (id) => delivery.terminalGone(id));
    ptys.on('exit', (id) => self.forget(id));

    const stats = new StatsService(
      () => ptys.pids(),
      (s) => opts.emit('stats:update', s),
      opts.appMemory,
    );

    const lib = await startLibrary({
      userData,
      workspace: { get: () => workspace.get(), set: (ws) => workspace.set(ws) },
      send: opts.emit,
      claudeExe: () => self.findClaude(),
      lang: opts.lang,
      protectedPaths: () =>
        [homedir(), userData, claudeConfigDir(), ...opts.protectedPaths()].filter(Boolean),
      running: (id) => ptys.has(id),
      busy: (ids) => stats.busy(ids),
      foreground: (ids) => stats.foreground(ids),
      claudeState: (id) => delivery.claudeState(id),
      kill: (id) => self.killTerminal(id),
      settled: () => ptys.settled(),
      git: () => which('git'),
    });

    workspace.setHooks({
      rebase: (ws) => lib.mover.rebaseIncoming(ws),
      changed: (ws) => lib.library.reconcile(ws),
    });
    self = new HostCore(opts, lib.library, lib.mover, lib.handlers, {
      profiles,
      workspace,
      snapshots,
      usage,
      delivery,
      hub,
      ptys,
      terminals,
      browser,
      stats,
      hubReady,
    });
    return self;
  }

  /** Once the first view is up: closed projects keep their snapshots, the library starts its background work. */
  startBackground(): void {
    this.fs.cleanup();
    this.snapshots.prune(
      new Set([
        ...this.workspace.get().projects.flatMap((p) => p.terminals.map((t) => t.id)),
        ...this.library.rememberedTerminalIds(),
      ]),
    );
    this.library.start();
  }

  /** A terminal's Claude session named it (atelier_set_title); returns what to tell Claude. */
  setTitle(terminalId: string, title: string): string {
    const term = this.workspace
      .get()
      .projects.flatMap((p) => p.terminals)
      .find((t) => t.id === terminalId);
    if (!term) return 'This terminal is no longer open.';
    if (term.nameLocked) return 'The user named this terminal by hand, so its title was kept.';
    this.workspace.learn((ws) => opsForClaudeTitle(ws, terminalId, title));
    return `Title set: "${title}"`;
  }

  /** A Claude session started in a terminal (its SessionStart hook): recorded so the terminal resumes it. */
  recordSession(terminalId: string, session: { sessionId: string; codeMode: boolean }): void {
    this.workspace.learn((ws) => opsForClaudeSession(ws, terminalId, session));
  }

  /** A (re)loaded view's terminal port. */
  attachPort(port: ViewPort): void {
    this.terminals.attachPort(port);
  }

  /** Before resuming a Claude session: see 'claude:prepare-resume'. */
  prepareResume(sessionId: string): Promise<ResumePlan> {
    if (!isSessionId(sessionId)) return Promise.resolve({ attach: null, fresh: false });
    const exe = this.findClaude();
    if (!exe) return Promise.resolve({ attach: null, fresh: false });
    this.prepareResumeFn ??= createResumePreparer(claudeRunner(exe, baseEnv()), Date.now, hasConversation);
    return this.prepareResumeFn(sessionId);
  }

  private forget(id: string): void {
    this.hub.revoke(id);
    this.delivery.terminalGone(id);
    this.opts.onTerminalGone?.(id);
  }

  killTerminal(id: string): void {
    this.terminals.kill(id);
    this.forget(id);
  }

  killAll(): void {
    for (const id of this.ptys.pids().keys()) this.killTerminal(id);
  }

  /**
   * Stops everything for quitting: stores are flushed, shells killed, the hub closed. Resolves when the shells are
   * gone (Windows kills them one at a time).
   */
  stop(): Promise<void> {
    this.frozen = true;
    this.workspace.freeze();
    this.workspace.flushPending();
    this.usage.flushPending();
    this.usage.stop();
    this.library.stop();
    this.terminals.stop();
    this.browser.stopAll();
    this.killAll();
    this.hub.stop();
    return this.ptys.settled();
  }

  get stopping(): boolean {
    return this.frozen;
  }

  private coreHandlers(): Handlers<Omit<HostInvoke, keyof LibraryChannels>> {
    return {
      'workspace:load': () => this.workspace.load(),
      'workspace:apply': (ops) => this.workspace.apply(ops),
      'profiles:list': async () => ({
        profiles: await this.profiles.list(),
        defaultId: await this.profiles.defaultId(this.opts.settings().defaultProfile),
      }),
      'term:attach': (req) => this.terminals.attach(req),
      'pty:kill': (id) => this.killTerminal(id),
      'pty:busy': (ids) => this.stats.busy(ids),
      'fs:info': (path) => {
        try {
          const s = statSync(path);
          return { exists: true, isDirectory: s.isDirectory() };
        } catch {
          return { exists: false, isDirectory: false };
        }
      },
      'fs:roots': () => this.fs.roots(),
      'fs:list': (dir, opts) => this.fs.list(dir, opts ?? {}),
      'fs:mkdir': (parent, name) => this.fs.mkdir(parent, name),
      'fs:rename': (path, name) => this.fs.rename(path, name),
      'fs:delete': (paths) => this.fs.remove(paths),
      'fs:exists': (dir, names) => this.fs.exists(dir, names),
      'fs:walk': (path) => this.fs.walk(path),
      'fs:read': (path, offset, length, expect) => this.fs.read(path, offset, length, expect),
      'fs:free': (dir) => this.fs.free(dir),
      'upload:begin': (name, size, dest) => this.fs.uploadBegin(name, size, dest),
      'upload:chunk': (id, data, offset) => this.fs.uploadChunk(id, data, offset),
      'upload:end': (id) => this.fs.uploadEnd(id),
      'upload:abort': (id) => this.fs.uploadAbort(id),
      'snapshot:delete': (id) => {
        this.snapshots.delete(id);
        // Forgotten for good: its browser profile goes too.
        this.browser.forget(id);
      },
      'browser:open': (id) => this.browser.open(id, 'local'),
      'browser:close-view': (id) => this.browser.closeView(id, 'local'),
      'browser:command': (id, c) => this.browser.command(id, c),
      'window:set-visible-stats': (path, ids) => this.stats.watch(path, ids),
      'claude:deliver-now': (id) => this.delivery.flush(id, true),
      'claude:seen': (id) => this.delivery.seen(id),
      'claude:available': () => !!this.findClaude(),
      'claude:usage': () => this.usage.current(),
      'claude:sessions': (projectPath) =>
        typeof projectPath === 'string' && projectPath ? listClaudeSessions(projectPath) : [],
      'claude:prepare-resume': (sessionId) => this.prepareResume(sessionId),
    };
  }
}

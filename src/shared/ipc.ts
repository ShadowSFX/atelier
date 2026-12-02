import type { ClaudeSessionInfo } from './launchers';
import type { NotifyKind } from './notify';
import type { Settings, SettingsPatch } from './settings';
import type { Profile, ShellKind } from './shell';
import type { Library, LibraryEntry, LibraryOp, LocalFacts } from './library';
import type { MovePlan, MoveProgress } from './move';
import type { ClaudeUsage } from './usage';
import type { ClaudeSessionRef, Workspace } from './workspace';
import type { WorkspaceOp } from './workspaceSync';
import type { FsListing, FsRoot, MkdirResult } from './files';
import type { BrowserCommand, BrowserInput, BrowserOpen, BrowserTab } from './browser';
import type {
  ConnectAnswer,
  ConnectionState,
  ConnectRequest,
  RemoteAdminStatus,
  SavedHostView,
  WindowHost,
} from './remote';

/**
 * The IPC contract between the renderer and the processes behind it.
 * - `Invoke` (= HostInvoke & ClientInvoke): renderer → request/response (ipcRenderer.invoke). Host channels are served
 *   by the host the window is attached to (src/host), client channels by this computer's main process.
 * - `Events` (= HostEvents & ClientEvents): notifications to the renderer.
 * - PTY data does not use these channels: it flows through a dedicated MessagePort (see `PtyFrame`).
 */

export interface SpawnRequest {
  terminalId: string;
  projectId: string;
  profileId: string;
  cwd: string;
  cols: number;
  rows: number;
  /** Extra variables from a launcher (Code Mode); main keeps only LAUNCH_ENV_KEYS. */
  env?: Record<string, string>;
}

export type SpawnResult =
  | { ok: true; pid: number; kind: ShellKind; distro?: string; cwd: string; cwdFallback: boolean }
  | { ok: false; error: string };

/**
 * A view asks the host for a terminal: the host starts it (restoring its last snapshot) unless it runs already, and
 * answers with its screen. `restart`: replace the shell (or start a stopped one) keeping the screen above.
 * The view's workspace is the live one (until the host owns it): it sends what the host needs to start the shell.
 */
export interface AttachRequest {
  terminalId: string;
  projectId: string;
  name: string;
  profileId: string;
  cwd: string;
  cols: number;
  rows: number;
  /** The Claude session to resume (already checked: no other terminal runs it). */
  claude?: ClaudeSessionRef | null;
  restart?: boolean;
}

export type TerminalStatus = 'starting' | 'running' | 'exited' | 'failed';

/** What a terminal's shell is doing, from the host. `rev` orders reports (newer ones win). */
export interface TerminalState {
  terminalId: string;
  rev: number;
  status: TerminalStatus;
  exitCode?: number;
  error?: string;
  kind?: ShellKind;
  distro?: string;
  /** The shell started in the home folder because this one doesn't exist (reported once). */
  cwdFallback?: string;
}

export type AttachResult =
  | {
      ok: true;
      /** The screen and scrollback to write into a reset xterm of cols × rows. */
      screen: string;
      /** Output up to this sequence number is in `screen`: data frames with `s <= seq` are skipped. */
      seq: number;
      cols: number;
      rows: number;
      /** This view sets the terminal's size (it typed last); otherwise it shows the terminal at cols × rows. */
      own: boolean;
      state: TerminalState;
    }
  | { ok: false; error: string };

/** Something a view may tell the user about (it words it in its own language and applies its own settings). */
export type NotifyIntent =
  | {
      terminalId: string;
      kind: 'command';
      code: number;
      elapsedMs: number;
      /** What the user typed after the prompt (at most 80 characters). */
      command?: string;
    }
  | { terminalId: string; kind: 'bell' };

export type PasteContent =
  | { kind: 'files'; paths: string[] }
  | { kind: 'image'; path: string }
  | { kind: 'text'; text: string }
  | { kind: 'empty' };

export interface PathInfo {
  exists: boolean;
  isDirectory: boolean;
}

/**
 * idle: the session waits for a prompt; busy: it is working; waiting: it needs an answer from the user (a
 * permission prompt, a question, plan approval); done: it finished a turn the user hasn't looked at yet.
 */
export type ClaudeState = 'idle' | 'busy' | 'waiting' | 'done';

/** What a `waiting` session asks for: a permission, or an answer (question, plan approval, MCP form). */
export type ClaudeAsk = 'permission' | 'question';

export interface ClaudeStatus {
  terminalId: string;
  /** null = no Claude session in this terminal. */
  state: ClaudeState | null;
  queued: number;
  /** Only while `waiting`. */
  asking?: ClaudeAsk;
}

export interface TerminalStats {
  terminalId: string;
  cpu: number;
  memory: number;
  /** Deepest descendant process (what the user is "running"), null when only the shell runs. */
  foreground: string | null;
}

export interface StatsSnapshot {
  cpu: number;
  memUsed: number;
  memTotal: number;
  disk: { path: string; used: number; total: number } | null;
  appMemory: number;
  terminals: TerminalStats[];
}

/**
 * checking: a check the user asked for is running; current: that check found nothing newer; available /
 * downloading: a newer version is being downloaded (`progress` 0..1 when the size is known); downloaded: installs
 * on restart or quit; manual: a newer version exists but can't be installed here (the exe's folder is read-only) —
 * `url` is where to download it; error: the check the user asked for failed; unsupported: this copy doesn't
 * update itself (development build, .deb install).
 */
export interface UpdateStatus {
  state:
    | 'idle'
    | 'checking'
    | 'current'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'manual'
    | 'error'
    | 'unsupported';
  version?: string;
  url?: string;
  progress?: number;
}

export interface NotifyRequest {
  terminalId: string;
  kind: NotifyKind;
  title: string;
  body: string;
}

/** Handled by the host the window is attached to (this computer's, or a remote one): its terminals, files, Claude. */
export interface HostInvoke {
  /** The host's workspace and its revision (every change bumps it and reaches the views as 'workspace:changed'). */
  'workspace:load': () => { ws: Workspace; rev: number };
  /** A view's changes since the last workspace it got (see shared/workspaceSync). */
  'workspace:apply': (ops: WorkspaceOp[]) => { rev: number };
  'profiles:list': () => { profiles: Profile[]; defaultId: string };
  'term:attach': (req: AttachRequest) => AttachResult;
  'pty:kill': (terminalId: string) => void;
  /** True when the terminal runs something besides its shell (used to confirm closing). */
  'pty:busy': (terminalIds: string[]) => string[];
  'fs:info': (path: string) => PathInfo;
  /** Where to start browsing the host's folders: home, desktop, drives. */
  'fs:roots': () => FsRoot[];
  /** A folder's subfolders (and files with `files`). */
  'fs:list': (dir: string, opts?: { files?: boolean; hidden?: boolean; filter?: string }) => FsListing;
  /** A new folder (a new project's) on the host. */
  'fs:mkdir': (parent: string, name: string) => MkdirResult;
  /** A file a remote window drops or pastes: written in chunks into the host's uploads folder. */
  'upload:begin': (name: string, size: number) => { id: string; path: string };
  'upload:chunk': (id: string, base64: string) => void;
  /** Resolves to the file's path on the host. */
  'upload:end': (id: string) => string;

  // ───────────── Each terminal's browser ─────────────
  /** Shows the terminal's browser in this view (started if needed); frames and tabs arrive on the terminal port. */
  'browser:open': (terminalId: string) => BrowserOpen;
  /** This view stops showing it (the browser keeps running for the terminal's Claude session). */
  'browser:close-view': (terminalId: string) => void;
  'browser:command': (terminalId: string, c: BrowserCommand) => void;
  'snapshot:delete': (terminalId: string) => void;
  'window:set-visible-stats': (projectPath: string | null, terminalIds: string[]) => void;
  'claude:deliver-now': (terminalId: string) => void;
  /** The user looked at a terminal whose Claude session finished (done → idle). */
  'claude:seen': (terminalId: string) => void;
  /** Claude Code is on the PATH of the host's process (the + menu's Claude entries). */
  'claude:available': () => boolean;
  /** The Claude plan's usage limits last reported by a session on the host (null: none, or they reset). */
  'claude:usage': () => ClaudeUsage | null;
  /** Resumable Claude sessions whose folder is the project's or one inside it, newest first. */
  'claude:sessions': (projectPath: string) => ClaudeSessionInfo[];
  /**
   * Before resuming a session: one still running in Claude Code's background is stopped when idle (attach = null,
   * resume as usual) or, when busy, its short id comes back to `claude attach` to. `fresh`: it has no conversation
   * (opened and closed without typing anything), so `claude --resume` would refuse it: a new session starts instead.
   */
  'claude:prepare-resume': (sessionId: string) => { attach: string | null; fresh: boolean };

  // ───────────── Project library ─────────────
  'library:load': () => Library;
  /** The host validates and applies the operation, saves, and broadcasts 'library:changed'. */
  'library:update': (op: LibraryOp) => Library;
  /** Adds folders (existing entries come back as they are); new ones are analyzed and queued for Claude. */
  'library:add': (paths: string[], collectionId?: string | null) => LibraryEntry[];
  /** Re-reads stale local facts (`force`: all of them) and checks which folders went missing. */
  'library:refresh': (ids?: string[], force?: boolean) => void;
  /** Asks Claude to describe these entries again. */
  'library:describe': (ids: string[]) => void;
  /** Points a missing entry at the folder the user found. Null: not a folder, or another entry has it. */
  'library:locate': (id: string, path: string) => LibraryEntry | null;
  /** The subfolders of `dir`, analyzed, for "Scan a folder". */
  'library:scan': (dir: string) => ScanItem[];
  /** Free and total space of the drives of these folders (library folders). */
  'library:disk': (paths: string[]) => DiskInfo[];
  /** What moving the entry's folder to `destination` (the final path) would do. */
  'move:plan': (entryId: string, destination: string) => MovePlan;
  /** Starts a planned move (progress arrives as 'move:progress'). `wait`: until Claude sessions are idle. */
  'move:start': (planId: string, wait: boolean) => boolean;
  'move:cancel': (moveId: string) => void;
  /** The renderer saved the snapshots of the terminals 'move:suspend' named and won't restart them. */
  'move:suspended': (moveId: string) => void;
  /** The renderer rebased its workspace after 'move:committed' (and saved it). */
  'move:applied': (moveId: string) => void;
}

/** Handled by this computer's main process: the window, its dialogs, clipboard, notifications, updates. */
export interface ClientInvoke {
  'app:info': () => {
    version: string;
    platform: string;
    hostname: string;
    home: string;
    locale: string;
    dev: boolean;
    /** Where settings, workspace and snapshots are kept. */
    dataDir: string;
    /** The portable exe's folder couldn't be written: data went to AppData instead. */
    dataFallback: boolean;
    /** Installing (copying the portable exe to the user's programs folder): possible, done, or not for this copy. */
    install: { state: 'available' | 'installed' | 'unsupported'; path: string };
  };
  'settings:load': () => Settings;
  'settings:save': (patch: SettingsPatch) => Settings;
  'clipboard:read-paste': () => PasteContent;
  'clipboard:write-text': (text: string) => void;
  'dialog:pick-folder': (title: string) => string | null;
  'dialog:save-text': (req: { title: string; defaultName: string; text: string }) => boolean;
  'shell:open-path': (path: string) => void;
  'shell:open-external': (url: string) => void;
  'shell:beep': () => void;
  /** Repaints the native caption buttons (title bar overlay) for the app theme. */
  'window:set-chrome': (colors: { background: string; symbol: string }) => void;
  /** Shows a desktop notification; false when the system can't show one. */
  'notify:show': (n: NotifyRequest) => boolean;
  /** The renderer got 'app:closing' and is handling it (it may ask the user before quitting). */
  'app:closing-ack': () => void;
  /**
   * Renderer finished flushing snapshots after 'app:closing' (or the user chose "Restart" on a downloaded update);
   * main may quit. `restart` relaunches Atelier with the update installed.
   */
  'app:ready-to-quit': (restart?: boolean) => void;
  /** Checks for an update now (the answer arrives as 'update:status'). */
  'update:check': () => void;
  /** Copies Atelier to the user's programs folder and restarts from there (resolves only when it failed). */
  'app:install': () => { ok: false; error: string };

  // ───────────── Remote access to this computer's host (managed only from here) ─────────────
  'remote:status': () => RemoteAdminStatus;
  'remote:configure': (patch: { enabled?: boolean; bind?: string; port?: number }) => RemoteAdminStatus;
  /** A new password: every device has to sign in again. */
  'remote:set-password': (password: string) => RemoteAdminStatus;
  'remote:revoke': (deviceId: string) => RemoteAdminStatus;
  'remote:kick': (clientId: string) => RemoteAdminStatus;
  /** Windows: lets the port through the firewall (asks for elevation once). */
  'remote:open-firewall': () => boolean;

  // ───────────── This window on another Atelier ─────────────
  /** The host this window shows: this computer's, or the remote one it is connected to. */
  'host:info': () => WindowHost;
  /** Connects to another Atelier; on success the window reloads on it. */
  'remote:connect': (req: ConnectRequest) => ConnectAnswer;
  /** Back to this computer's host (the window reloads). */
  'remote:disconnect': () => void;
  'remote:connection': () => ConnectionState;
  'remote:hosts': () => SavedHostView[];
  'remote:forget': (id: string) => SavedHostView[];
  /**
   * Files of this computer (dropped, pasted) as the window's host sees them: the same paths here, copies in the host's
   * uploads folder when the window shows another computer. Folders can't be sent (null in their place).
   */
  'files:to-host': (paths: string[]) => (string | null)[];
  /** The folder Atelier was started with (`atelier <dir>`, Open with), once the window is ready for it. */
  'app:take-open': () => string | null;
  /** A desktop notification of this computer's terminals was clicked while remote: the terminal to show. */
  'app:take-activation': () => string | null;
}

/**
 * The single IPC contract between main and renderer: what the renderer may invoke. Host channels go to the host the
 * window is attached to, client channels stay in this computer's main process.
 */
export type Invoke = HostInvoke & ClientInvoke;

/** Every host channel, checked complete by the compiler: main routes these to the host. */
export const HOST_INVOKE = {
  'workspace:load': true,
  'workspace:apply': true,
  'profiles:list': true,
  'term:attach': true,
  'pty:kill': true,
  'pty:busy': true,
  'fs:info': true,
  'fs:roots': true,
  'fs:list': true,
  'fs:mkdir': true,
  'upload:begin': true,
  'upload:chunk': true,
  'upload:end': true,
  'browser:open': true,
  'browser:close-view': true,
  'browser:command': true,
  'snapshot:delete': true,
  'window:set-visible-stats': true,
  'claude:deliver-now': true,
  'claude:seen': true,
  'claude:available': true,
  'claude:usage': true,
  'claude:sessions': true,
  'claude:prepare-resume': true,
  'library:load': true,
  'library:update': true,
  'library:add': true,
  'library:refresh': true,
  'library:describe': true,
  'library:locate': true,
  'library:scan': true,
  'library:disk': true,
  'move:plan': true,
  'move:start': true,
  'move:cancel': true,
  'move:suspended': true,
  'move:applied': true,
} as const satisfies Record<keyof HostInvoke, true>;

export const CLIENT_INVOKE = {
  'app:info': true,
  'settings:load': true,
  'settings:save': true,
  'clipboard:read-paste': true,
  'clipboard:write-text': true,
  'dialog:pick-folder': true,
  'dialog:save-text': true,
  'shell:open-path': true,
  'shell:open-external': true,
  'shell:beep': true,
  'window:set-chrome': true,
  'notify:show': true,
  'app:closing-ack': true,
  'app:ready-to-quit': true,
  'update:check': true,
  'app:install': true,
  'remote:status': true,
  'remote:configure': true,
  'remote:set-password': true,
  'remote:revoke': true,
  'remote:kick': true,
  'remote:open-firewall': true,
  'host:info': true,
  'remote:connect': true,
  'remote:disconnect': true,
  'remote:connection': true,
  'remote:hosts': true,
  'remote:forget': true,
  'app:take-activation': true,
  'files:to-host': true,
  'app:take-open': true,
} as const satisfies Record<keyof ClientInvoke, true>;

/** Handler map for a set of channels (sync or async). */
export type Handlers<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => R | Promise<Awaited<R>>
    : never;
};

export interface ScanItem {
  path: string;
  name: string;
  facts: LocalFacts;
  /** Already in the library (under this entry id). */
  entryId: string | null;
}

export interface DiskInfo {
  path: string;
  free: number;
  total: number;
}

/** Sent by the host the window is attached to. */
export interface HostEvents {
  'stats:update': (s: StatsSnapshot) => void;
  'claude:status': (s: ClaudeStatus) => void;
  'terminal:state': (s: TerminalState) => void;
  'notify:intent': (n: NotifyIntent) => void;
  /** The workspace changed (a view's operations, or what the host found out: a directory, a Claude session). */
  'workspace:changed': (ws: Workspace, rev: number) => void;
  /** The Claude plan's usage limits changed (a new report, or a window reset). */
  'claude:usage': (u: ClaudeUsage | null) => void;
  'library:changed': (lib: Library) => void;
  'move:progress': (p: MoveProgress) => void;
  /** A move is about to stop these terminals: save their snapshots, don't show them as exited, then ack. */
  'move:suspend': (moveId: string, terminalIds: string[]) => void;
  /** The folder moved: rebase the workspace (oldPath → newPath), ack with 'move:applied', restart the terminals. */
  'move:committed': (moveId: string, oldPath: string, newPath: string, terminalIds: string[]) => void;
  /** The move didn't happen: start the suspended terminals again where they were. */
  'move:aborted': (moveId: string, terminalIds: string[]) => void;
}

/** Sent by this computer's main process. */
export interface ClientEvents {
  'app:open-project': (path: string) => void;
  'app:closing': () => void;
  'gpu:restored': () => void;
  'update:status': (s: UpdateStatus) => void;
  /** The user clicked a desktop notification of this terminal. */
  'notify:activate': (terminalId: string) => void;
  /** Remote access to this computer changed (a client connected, a device was revoked…). */
  'remote:changed': (s: RemoteAdminStatus) => void;
  /** This window's connection to another Atelier changed (reconnecting, failed, back to local). */
  'remote:connection': (s: ConnectionState) => void;
}

export type Events = HostEvents & ClientEvents;

export const HOST_EVENTS = {
  'stats:update': true,
  'claude:status': true,
  'terminal:state': true,
  'notify:intent': true,
  'workspace:changed': true,
  'claude:usage': true,
  'library:changed': true,
  'move:progress': true,
  'move:suspend': true,
  'move:committed': true,
  'move:aborted': true,
} as const satisfies Record<keyof HostEvents, true>;

export const CLIENT_EVENTS = {
  'app:open-project': true,
  'app:closing': true,
  'gpu:restored': true,
  'update:status': true,
  'notify:activate': true,
  'remote:changed': true,
  'remote:connection': true,
} as const satisfies Record<keyof ClientEvents, true>;

/** Emits a host event to the views attached to the host. */
export type HostEmit = <K extends keyof HostEvents>(channel: K, ...args: Parameters<HostEvents[K]>) => void;

/** Messages on the PTY MessagePort. */
export type PtyFrame =
  /** `s`: the terminal's output sequence number after this chunk (characters since its screen began). */
  | { t: 'data'; id: string; d: string; s: number }
  | { t: 'exit'; id: string; code: number }
  | { t: 'input'; id: string; d: string }
  | { t: 'resize'; id: string; cols: number; rows: number }
  | { t: 'ack'; id: string; n: number }
  /** The terminal's size changed; `own`: this view sets it (else it shows the terminal at that size). */
  | { t: 'size'; id: string; cols: number; rows: number; own: boolean }
  /** This view fell too far behind and is no longer sent the output: it attaches again (a fresh screen). */
  | { t: 'stale'; id: string }
  /**
   * The terminal's browser: a frame of the tab on screen (base64; PNG when `png`, else JPEG) of a page of w × h CSS
   * pixels.
   */
  | { t: 'bframe'; id: string; data: string; w: number; h: number; png?: boolean }
  /** Its tabs changed (`closed`: the browser went away). */
  | { t: 'btabs'; id: string; tabs: BrowserTab[]; active: string | null; closed?: boolean }
  /** From a view: mouse or keyboard on the browser. */
  | { t: 'binput'; id: string; ev: BrowserInput }
  /** From a view: it drew the last frame (the next one may come). */
  | { t: 'bdrawn'; id: string };

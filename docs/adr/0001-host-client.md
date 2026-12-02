# ADR 0001: Atelier as host + views (background host, remote access)

Status: accepted (2026-11-28)

## Context
The owner wants to install Atelier, keep it running in the background at logon, connect to it from another Atelier
with a global password, see and drive the server's whole session (projects, terminals, Claude, files, a per-terminal
browser), and get the local workspace back untouched on disconnect. Local use stays first-class.

Today the renderer owns the live state: the workspace (saved whole, debounced), each terminal's screen (xterm),
snapshots, `read_output`, shell startup and Claude resume, OSC side effects and notification policy. Closing or
reloading the window kills every shell.

## Decision
- **The host owns the state; windows and remote clients are views.** `src/host` is Node-only (ESLint forbids
  Electron there) so it also runs headless later. `src/main` is the Electron shell: window, tray, dialogs, clipboard,
  notifications, updater, and a HostRouter that points the window at the in-process host or at a remote one.
- **One view protocol** (RPC + events + PTY frames with sequence numbers) over a MessagePort locally and a TLS
  WebSocket remotely. Switching host reloads the renderer; reloading re-attaches instead of killing shells.
- **Host-side terminal state:** `@xterm/headless` + `@xterm/addon-serialize` per terminal (in a worker thread).
- **Workspace ops** (like LibraryOp) applied by the host with a revision and broadcast; per-view state (active tab,
  selection) stays in each view.
- **Remote:** wss with a self-signed certificate pinned on first use, scrypt password, revocable device tokens,
  rate limiting without trusting the source address, admin operations only from the in-process view. Direct
  connection over LAN/VPN (Tailscale); no relay.
- **Background host:** login item (`--background`) running as the user, tray icon; "install" copies the app from
  the portable exe to %LOCALAPPDATA%\Programs\Atelier. A per-OS-user host lock keeps one host per user.
- **Files:** a view browses the host's folders and files (`fs:*` host channels) and moves files both ways in chunks
  over the same RPC (`fs:read` stateless reads; `upload:*` into a folder); the transfer engine runs in the view's
  main process (`main/transfers`), so the same code serves this computer's host and a remote one.
- **Browser:** one Chromium per terminal (own profile, fixed loopback CDP port), started on demand; Claude uses it
  through chrome-devtools-mcp, views see it through a CDP screencast with tabs.

## Spike results (F0, 2026-11-28)
Measured with @xterm/headless 6.0.0 + @xterm/addon-serialize 0.14.0 on Node 24, ConPTY (Git Bash):
- Serialize + replay into a terminal **of the same size** reproduces the screen, scrollback, cursor, the alternate
  screen with the normal buffer under it, and modes (app cursor keys, bracketed paste, mouse tracking).
- **Not serialized:** the SGR mouse encoding (`?1006`) and cursor visibility (`?25l`). The host tracks these
  modes itself and appends them to an attach snapshot.
- Replay at a **different size** differs on almost every row: a view writes a snapshot only after taking the host's
  cols/rows.
- Parsing throughput: ~32 MB/s with batched writes (4 MB/s when awaiting every 64 KB chunk). Parsing runs in a
  worker thread and the PTY pauses on the parser's backlog as well as the driving view's.
- `xterm.write` throws "write data discarded" past its internal buffer: the host must respect write callbacks.

## Consequences
- Every side effect of terminal output (cwd, Claude session end, notifications, resume) happens once, in the host.
- Settings split into host-owned and client-owned keys; remote secrets live in `Atelier.data/remote/`.
- E2E runs two app instances with different `ATELIER_USER_DATA` folders.

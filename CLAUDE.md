# Atelier — project-based terminal workspace

Electron + TypeScript + React + xterm.js 6 + node-pty. Projects (directories) are tabs in the title bar; each
project's terminals are listed in the left sidebar and shown in up to 3 columns. Claude Code sessions started in an
Atelier terminal talk only to the sessions of their own project (the "hub").

Atelier is a **host** (`src/host`: terminals, workspace, Claude hub, library, files, each terminal's browser) and
**views** of it: this computer's window, and windows of other computers connected through remote access (ADR
`docs/adr/0001-host-client.md`). The host keeps running in the tray when the window closes (if the user chose so),
and a window can show another computer's host and come back to its own. On Linux the host also runs without a
desktop, as a systemd service of one account (`atelier-server`, `src/server`, ADR `docs/adr/0002-linux-server.md`).

## Commands
- Dev: `npm run dev` (electron-vite, renderer HMR).
- Checks: `npm run typecheck`, `npm run lint`, `npm test` (Vitest, `tests/unit`).
- Build: `npm run build` (allowed for Claude in this repo). E2E: `npm run build && npm run e2e` (Playwright drives the
  built app with a throwaway profile via `ATELIER_USER_DATA`; `window.__atelier` exposes terminal text because WebGL
  draws on a canvas). Every Vitest/Playwright run points TEMP/TMP/TMPDIR at one folder of its own and removes it at the
  end (`tests/tmp-root.ts`, global setup): tests make their folders with `mkdtempSync(join(tmpdir(), …))`.
  `ATELIER_E2E_CLAUDE=1 npm run e2e` also runs two real Claude Code sessions through the hub
  (uses the API). Note: the app asks before closing terminals that run programs; tests destroy the window instead.
- Packaged check: `npm run dist:win`, then `ATELIER_PACKAGED_EXE=release/win-unpacked/Atelier.exe npx playwright test
  tests/e2e/packaged.spec.ts` (drives the packaged app from outside: its fuses refuse a main-process debugger).
- E2E inherit the environment: run them without `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` (launch.spec checks it) and,
  inside an Atelier terminal, without `ATELIER_HUB`/`ATELIER_TOKEN` in manual probes (they would reach the real one).
- Linux server check (the .deb must be built on Linux: node-pty compiles there): build it on the owner's homelab
  (`ssh relic@debian`, see memory), `sudo apt install ./Atelier-x-amd64.deb`, `sudo atelier-server setup --user <test
  account> --create --bind <ip> --password-stdin --yes`, then `ATELIER_SERVER_ADDRESS=<ip>:47600
  ATELIER_SERVER_PASSWORD=… ATELIER_SERVER_SSH=relic@debian npx playwright test tests/e2e/server.spec.ts`. Clean up
  everything afterwards (purge the package, `userdel -r` the test account, the drop-in).
- Packages: `npm run dist` / `dist:win` / `dist:linux` — the owner's call, not Claude's. Release: push tag `vX.Y.Z`
  (`.github/workflows/release.yml` publishes `Atelier.exe` + `Atelier.exe.sha256` + AppImage + deb + latest-linux.yml).
- Windows ships as ONE portable `Atelier.exe` (no installer). Its stub unpacks the app to %TEMP% on every launch
  (silently) and sets `PORTABLE_EXECUTABLE_DIR/FILE`. Data lives in `Atelier.data\` next to the exe
  (`main/dataDir.ts`, imported first; AppData only when that folder isn't writable; `ATELIER_USER_DATA` wins).
  Self-update: `main/portableUpdater.ts` (GitHub → `.new` verified by SHA-256 → renamed in on restart/quit).
  0.1.0 was an NSIS install: releases still carry `Atelier-Setup-x.exe` + `latest.yml` for it; the installed copy
  swaps its own Atelier.exe for the portable one and the portable exe removes the setup's files and registry keys.

## Layout
- `src/shared` — pure logic, tested: IPC contract (`ipc.ts`, the only one), workspace model + ≤3-column layout
  (`workspace.ts`), settings (zod, tolerant), schemes, colors, path conversion/quoting/OSC 7 (`shell.ts`), hub
  protocol, i18n (`i18n.ts`: add es and en in one entry; a test checks both and their placeholders).
- `src/host` — the host core, Node only (ESLint forbids Electron there), composed in `HostCore.ts`:
  `pty/PtyManager` (batching; pauses on its readers' load), `terminals/` (`TerminalHub`: one headless xterm
  `Screen` per terminal, views attach with a sequence number, OSC 133/7 effects, Claude resume, notify intents,
  snapshots; several views, size set by the one that types), `workspace/WorkspaceService` (the workspace, changed by
  operations), `hub/` (HubServer + Delivery), `claude/`, `library/` (`LibraryHost`: library + moves), `fs/`
  (folders and files of the host: picker, explorer list/rename/delete/walk/read, uploads), `browser/` (one Chromium per terminal over `--remote-debugging-pipe`; `CdpMux`
  shares the pipe with the terminal's Claude session at a secret loopback address), `remote/` (TLS server, password +
  device tokens; `compose.ts` starts it for both shells), `hostLock.ts` (one host per OS user), `shell/`, `stats/`,
  `store/`.
- `src/server` — the Linux server (`atelier-server`, Node only like `src/host`; entry `out/main/server.js` run with
  `ELECTRON_RUN_AS_NODE=1`): `run.ts` (the host without a window, the login shell's PATH, stops in order on SIGTERM,
  `restart-when-idle`), `admin.ts` (its command line's socket `/run/atelier-server/admin.sock`, 0600 in a 0700
  folder), `cli.ts` (status, password, config, devices, revoke, kick), `setup.ts` (`sudo atelier-server setup`:
  account, drop-in, linger, address, password). Packaged pieces: `resources/server` (wrapper, unit, PAM file) and
  `resources/deb` (electron-builder's maintainer scripts + the server's; LF only, a test checks them).
- `src/main` — the Electron shell, composed in `index.ts`: window, tray + login item (`background.ts`), install, notifier, clipboard, updater, `HostRouter` (host channels → this host or the remote one),
  `remote/` (client: connection, saved hosts, local notices while remote, uploads), `transfers/`
  (`TransferManager`: the explorer's downloads to Downloads/<project> and uploads into a host folder, through
  `HostRouter`; `dragOut`: files fetched ahead to drag out of the window).
- `src/agent` — run by Claude Code with `ELECTRON_RUN_AS_NODE=1` (Atelier's exe acts as node): `mcp.ts` (atelier_*
  tools), `hook.ts` (session state), `browser.ts` (atelier-browser: chrome-devtools-mcp on the terminal's browser).
- `src/preload` — typed `window.atelier` API; the PTY MessagePort is handed to the page with window.postMessage.
- `src/renderer` — Zustand stores (`state/app`, `state/workspace`, `state/runtime`); components never call IPC
  directly, store actions do. `terminal/TerminalController` (port of RDMan's bridge.js, one per terminal) and
  `terminal/registry` (lifecycle, WebGL budget, snapshots).

## Rules that matter
- **The host owns the state; views show it.** Workspace changes go as operations (`shared/workspaceSync`), what the
  host learns (cwd, Claude sessions, titles) it applies itself. Side effects of terminal output happen once, in the
  host. The IPC contract is split: `HostInvoke`/`HostEvents` (routed to the window's host, reachable remotely) and
  `ClientInvoke`/`ClientEvents` (this computer's main only: window, dialogs, clipboard, updates, `remote:*` admin).
  Compiler-checked lists (`HOST_INVOKE`, `CLIENT_INVOKE`…); a channel goes in exactly one.
- Terminals are attached (`term:attach`): reloading the window or switching host never kills shells. Every way out
  of the process stops the shells one at a time (`will-quit`).
- Remote access: off by default, loopback by default; remote views may call `HostInvoke` only; admin is local only.
  Never trust a loopback address as local (tunnels). The Linux server is administered only through its local socket
  (`atelier-server …`), never over the network; it never runs as root, and its unit starts only once setup wrote the
  account's drop-in. A terminal's browser has no debugging port: other processes on the machine (other accounts) can't
  drive it; its Claude session gets a per-terminal secret address. Throwaway profiles (`ATELIER_USER_DATA`) never update, never
  register login items, and expose `globalThis.__atelierHost` for tests.
- **Terminals are opened once and never re-mounted.** Their host element moves between a pane body and the
  off-screen parking area (`registry.attachTerminal/releaseTerminal`); showing one refits, clears the glyph atlas and
  repaints (`repaintSoon`). This is what prevents stale text. WebGL is kept only for visible + 3 recent terminals.
- Parked terminals don't resize their PTY (`fitNow` ignores non-forced fits while hidden).
- PTY output → renderer only through the MessagePort; xterm's write callback acks; main pauses the PTY above
  `FLOW_HIGH_WATER`. Constants live in `shared/constants.ts`.
- Hub scope comes from the token (`HubServer.issueToken`), never from the client. `Delivery` types a message into an
  idle session as a bracketed paste (control characters stripped) + Enter; otherwise queues it. Never into a
  permission prompt. A terminal's Claude state is cleared when its shell (re)starts or its shell prompt (OSC 133;A)
  comes back. Shell env drops a parent Claude Code session's variables (`STRIP_ENV` in PtyManager).
- Git Bash reports `pwd -W` in OSC 7 (Windows paths); WSL paths map to `\\wsl.localhost\<distro>\…`.
- Shell scripts: `atelier.ps1` must stay ASCII (PowerShell 5.1 reads BOM-less files as ANSI; a test checks it);
  bash/zsh are written with LF. Every script emits OSC 133 A/B/D, OSC 7 (percent-encoded) and `633;P;GitBranch`.
- Native modules must not need a compiler: node-pty uses its N-API prebuilds on Windows (`npmRebuild: false`),
  Win32 calls (process tree, CF_HDROP clipboard) go through koffi.
- npm 11 gates install scripts: new native deps must be added to `allowScripts` in package.json.
- Explorer (right panel, Ctrl+Shift+E, `renderer/features/explorer`): transfers are a plan (names the destination
  OS can't have → '_', case-only twins → " (1)" where it ignores case, conflicts, space) then a run in main, 1 MiB
  base64 chunks, 4 in flight, byte for byte (line ends never touched). Half files are `*.atelier-part*` (listings
  hide them; the host drops an abandoned one after `UPLOAD_IDLE_MS`). `fs:delete` refuses roots, home and open
  projects' folders. Uploads into the terminal's uploads folder keep their 512 MiB limit; the explorer's have none.
- Electron 45's `clipboard` is async (web-style `read()/readText()`).
- Colors only through CSS variables in `styles/tokens.css` (RDMan's tokens); UI text only through `t()/useT()`.
- Project library: main owns `library.json` (renderer sends `LibraryOp`s); an open tab is a workspace Project with its
  entry's id; a closed tab's terminals live in `entry.remembered` (their snapshots are kept). Moves are driven by main
  (`library/move.ts`, journaled in `move-journal.json`): stop the terminals inside, rename (or copy + verify across
  drives), then Claude data, git worktrees, rebase and restart. A folder Windows won't rename (a program keeps files
  open) never fails the move: it waits in phase `blocked` (copy kept, terminals stopped, the programs named through
  the Restart Manager, `library/holders.ts`) until `move:retry` or cancel; after a wait a copy is re-measured and made
  again if the original changed. Progress shows on the card, the tab, the pane and the library button; a failure
  stays on the card until dismissed. Descriptions are off in throwaway profiles
  (`ATELIER_USER_DATA`) unless `ATELIER_E2E_CLAUDE`.
- Commit messages: no co-author trailer.

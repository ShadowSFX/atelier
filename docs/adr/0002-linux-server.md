# ADR 0002: Atelier as a headless Linux server

Status: accepted (2026-11-29)

## Context
The owner wants a Debian machine without a desktop to run Atelier for one account, reached from Atelier on other
computers (ADR 0001's remote access). The Linux host needed a desktop: Electron's window, the tray, an XDG autostart
entry, and remote access administered only from the window.

## Decision
- **A second composition root, `src/server`, plain Node.** The host core (`src/host`) already had no Electron in
  it. `atelier-server run` composes `HostCore` + `RemoteServer` (shared with the desktop through
  `host/remote/compose.ts`) without a window, run by Atelier's own executable with `ELECTRON_RUN_AS_NODE=1` (the
  fuse the agent scripts already use): no display, no X libraries loaded, the same `app.asar`.
- **A system unit of one account.** `atelier-server.service` ships with the .deb but has no `User=`: `sudo
  atelier-server setup` picks an existing account or creates one (own home, own group), writes a drop-in with
  `User=`/`Group=`/`XDG_RUNTIME_DIR`, turns on lingering (the account's `/run/user/<uid>` and user manager from
  boot) and enables the unit. `ConditionPathExists=` on the drop-in and a check in `run.ts` keep it from ever
  running as root. Data is the account's `~/.config/Atelier`, the folder the desktop app uses on Linux, and the
  per-user host lock keeps the two from running at once (exit 4, not restarted).
- **PAM without pam_systemd.** `PAMName=atelier-server` gives the account's limits and umask
  (`common-session-noninteractive`). With `common-session`, pam_systemd moved the service into a login session
  scope (`session-c1.scope`): its journal left the unit and systemd no longer contained its processes.
- **Administration only on the machine.** The command line talks to the running server over a Unix socket in
  `RuntimeDirectory=` (0700, socket 0600): the account and root, nobody else, never the network. Requests are
  checked one by one (`handleAdmin`).
- **Updates without killing work.** The .deb's postinst asks a running server to `restart-when-idle`: it exits 75
  (restarted by systemd with the new files) once nobody is connected and no terminal runs a program; screens come
  back from snapshots and Claude sessions resume.
- **The login environment.** systemd's PATH would hide `~/.local/bin/claude` and friends: the server reads the
  account's login shell environment once (`$SHELL -l -i -c 'env -0'`, 10 s) and keeps the service's own variables.
- **The terminal browser has no debugging port** (all platforms). With `--remote-debugging-port` on loopback, any
  process of any account could drive another account's browser (seen on the homelab: relic drove ateliertest's
  Chromium). Now Chrome runs with `--remote-debugging-pipe` (fd 3/4) and exits with Atelier; `CdpMux` shares that
  one connection between Atelier's screencast and the terminal's Claude session (chrome-devtools-mcp
  `--wsEndpoint`), which reaches it at `ws://127.0.0.1:<port>/devtools/browser/<32-byte secret>` (anything else
  404, no `/json`); the browser starts on the first connection. The mux renumbers ids, keeps each session to the
  client that attached it (auto-attached ones to the clients that asked), virtualizes target discovery and
  auto-attach across clients, refuses `Browser.close`, and detaches what a client leaves behind.

## Spike results (F0, 2026-11-29, Debian 13 trixie, kernel 6.12, headless)
- `ELECTRON_RUN_AS_NODE=1 /opt/Atelier/atelier` reads `app.asar`, loads node-pty (compiled on Linux) and runs bash
  with no `DISPLAY`/`WAYLAND_DISPLAY`. The homelab has GNOME's libraries installed, so a minimal server's missing
  libraries were not measured; the .deb's `depends` pulls GTK/NSS anyway.
- Chromium 156 and Chrome (Windows) answer over `--remote-debugging-pipe` and exit when the pipe closes (the
  parent SIGKILLed): no leftover browser to adopt; the saved-port adoption was removed.
- electron-builder runs our `afterInstall`/`afterRemove` through its template engine (only its `${macros}`); fpm
  keeps them as postinst/postrm. `recommends: [chromium]` lands in the control file.
- Reinstalling the .deb under a running server with a busy terminal left it running with the restart pending.

## Consequences
- One Linux account per server for now; several accounts (a gateway, PAM sign-in) can come later on top of the same
  host.
- The .deb installs GTK/NSS libraries on servers too (Electron's binary links them), without an X server.
- Checks of the Linux side run on a real machine (the owner's homelab), with a full cleanup afterwards.

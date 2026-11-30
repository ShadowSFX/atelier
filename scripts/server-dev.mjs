// npm run server:dev [-- <atelier-server command>]: the Linux server from source, with Electron as node, on a
// throwaway profile (ATELIER_USER_DATA, default .server-dev/) and its own admin socket. Run "npm run build" first.
//   npm run server:dev                      → atelier-server run (remote access per ATELIER_REMOTE_LISTEN/_PASSWORD)
//   npm run server:dev -- status            → its command line, against that server
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import electron from 'electron';

const root = resolve(import.meta.dirname, '..');
const data = process.env.ATELIER_USER_DATA ?? join(root, '.server-dev');
mkdirSync(data, { recursive: true });
const socket =
  process.env.ATELIER_ADMIN_SOCKET ??
  (process.platform === 'win32' ? '\\\\.\\pipe\\atelier-server-dev' : join(tmpdir(), 'atelier-server-dev', 'admin.sock'));
const args = process.argv.slice(2);
const child = spawn(electron, [join(root, 'out', 'main', 'server.js'), ...(args.length ? args : ['run'])], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ATELIER_USER_DATA: data, ATELIER_ADMIN_SOCKET: socket },
});
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
child.on('exit', (code) => process.exit(code ?? 0));

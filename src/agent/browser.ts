/**
 * MCP server "atelier-browser" for Claude Code sessions started in an Atelier terminal (stdio; run with
 * ELECTRON_RUN_AS_NODE=1): chrome-devtools-mcp, driving this terminal's own browser on the host (the one its
 * windows show in the terminal's browser panel). The browser starts only when Claude first uses it: until then a
 * local proxy stands at the address chrome-devtools-mcp is given.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { connect, createServer, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { HubClient, hubEnv } from './hubClient';

const env = hubEnv();

/** The terminal's browser (started by the host on first use): its DevTools port on loopback. */
let target: Promise<number> | null = null;
function browserPort(hub: HubClient): Promise<number> {
  target ??= hub.request<string>('browser_endpoint', {}, 30_000).then((url) => Number(new URL(url).port));
  // A failed start is asked again next time.
  target.catch(() => (target = null));
  return target;
}

function proxy(hub: HubClient): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer((client: Socket) => {
      client.pause();
      browserPort(hub).then(
        (port) => {
          const upstream = connect(port, '127.0.0.1', () => {
            client.pipe(upstream);
            upstream.pipe(client);
            client.resume();
          });
          upstream.on('error', () => client.destroy());
          client.on('error', () => upstream.destroy());
        },
        () => client.destroy(),
      );
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      if (a && typeof a === 'object') resolve(a.port);
      else reject(new Error('no port'));
    });
  });
}

function chromeDevtoolsMcp(): string {
  const req = createRequire(__filename);
  // In the packaged app it is unpacked next to app.asar (it runs as its own process).
  const pkg = req
    .resolve('chrome-devtools-mcp/package.json')
    .replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  return join(dirname(pkg), 'out', 'Default', 'gen', 'src', 'bin', 'chrome-devtools-mcp.js');
}

async function main(): Promise<void> {
  if (!env) {
    process.stderr.write('atelier-browser: this Claude session was not started from an Atelier terminal\n');
    process.exit(1);
  }
  const hub = new HubClient(env, 'mcp');
  const port = await proxy(hub);
  // Nothing leaves the machine on Atelier's behalf: no usage statistics, no CrUX lookups of trace URLs.
  const args = [
    chromeDevtoolsMcp(),
    '--browserUrl',
    `http://127.0.0.1:${port}`,
    '--no-usage-statistics',
    '--no-performance-crux',
  ];
  const child = spawn(process.execPath, args, {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.on('exit', (code) => process.exit(code ?? 0));
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => child.kill());
}

void main().catch((err: unknown) => {
  process.stderr.write(`atelier-browser: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

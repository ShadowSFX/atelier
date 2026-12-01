/**
 * MCP server "atelier-browser" for Claude Code sessions started in an Atelier terminal (stdio; run with
 * ELECTRON_RUN_AS_NODE=1): chrome-devtools-mcp, driving this terminal's own browser on the host (the one its
 * windows show in the terminal's browser panel). The host gives a secret loopback address for it; the browser starts
 * only when chrome-devtools-mcp first connects there (its first tool call).
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { HubClient, hubEnv } from './hubClient';

const env = hubEnv();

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
  const endpoint = await hub.request<string>('browser_endpoint', {}, 30_000);
  // Nothing leaves the machine on Atelier's behalf: no usage statistics, no CrUX lookups of trace URLs.
  const args = [
    chromeDevtoolsMcp(),
    '--wsEndpoint',
    endpoint,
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

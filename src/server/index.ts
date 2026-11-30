/**
 * atelier-server: Atelier on a Linux machine without a desktop. Run with Atelier's own executable as node
 * (/usr/bin/atelier-server sets ELECTRON_RUN_AS_NODE=1). `run` is the service systemd starts; the other commands
 * administer it through its local socket (see ./cli), `setup` sets the system up (see ./setup).
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { adminCommand, defaultIo, parseArgs, tr, usage } from './cli';

/** The app's root (this file is out/main/server.js inside it). */
const appPath = resolve(__dirname, '..', '..');

function version(): string {
  try {
    return (JSON.parse(readFileSync(join(appPath, 'package.json'), 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

async function main(argv: string[]): Promise<number> {
  const io = defaultIo();
  const p = parseArgs(argv);
  if ('error' in p) return usage(io, p.error);
  switch (p.command) {
    case 'help':
    case '--help':
    case '-h':
      io.out(tr(io, 'server.help'));
      return 0;
    case 'version':
    case '--version':
      io.out(version());
      return 0;
    case 'run': {
      const { runServer } = await import('./run');
      const { log } = await import('../host/log');
      process.on('uncaughtException', (err) => log.error('uncaught', err));
      process.on('unhandledRejection', (err) => log.error('unhandled rejection', err));
      const server = await runServer({ version: version(), appPath, execPath: process.execPath });
      if (typeof server === 'number') return server;
      for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
        process.once(signal, () => void server.stop(0));
      return server.stopped;
    }
    case 'setup': {
      const { runSetup } = await import('./setup');
      return runSetup(p, io);
    }
    default:
      return adminCommand(p, io);
  }
}

void main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  },
);

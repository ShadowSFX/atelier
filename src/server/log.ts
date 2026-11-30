import { format } from 'node:util';
import type { HostLogger } from '../host/log';

/** sd-daemon priorities: journald reads them from the start of each line. */
const PRIORITY = { error: 3, warn: 4, info: 6 } as const;

/**
 * The server's log: stderr, which systemd sends to the journal (`journalctl -u atelier-server`). Under systemd each
 * line starts with its priority; started by hand, with the time and the level.
 */
export function serverLogger(
  write: (s: string) => void = (s) => void process.stderr.write(s),
  journal = !!process.env.JOURNAL_STREAM,
): HostLogger {
  const out = (level: keyof typeof PRIORITY, args: unknown[]) => {
    const text = format(...args.map((a) => (a instanceof Error ? (a.stack ?? a.message) : a)));
    const prefix = journal ? `<${PRIORITY[level]}>` : `${new Date().toISOString()} ${level.padEnd(5)} `;
    write(
      text
        .split(/\r?\n/)
        .map((l) => prefix + l)
        .join('\n') + '\n',
    );
  };
  return {
    info: (...a) => out('info', a),
    warn: (...a) => out('warn', a),
    error: (...a) => out('error', a),
  };
}

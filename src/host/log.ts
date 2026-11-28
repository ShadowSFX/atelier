/**
 * The host core's logger. src/host never imports Electron (it must also run as plain Node), so the process that
 * composes it hands in its logger with setHostLogger; until then messages go to the console.
 */
export interface HostLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

let current: HostLogger = console;

export function setHostLogger(logger: HostLogger): void {
  current = logger;
}

export const log: HostLogger = {
  info: (...args) => current.info(...args),
  warn: (...args) => current.warn(...args),
  error: (...args) => current.error(...args),
};

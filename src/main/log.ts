import electronLog from 'electron-log/main';
import { setHostLogger } from '../host/log';

/** File + console logging (userData/logs/main.log). */
electronLog.initialize();
electronLog.transports.file.maxSize = 5 * 1024 * 1024;
electronLog.transports.console.level = process.env.NODE_ENV === 'development' ? 'debug' : 'warn';
// The host core (src/host) logs through the same files.
setHostLogger(electronLog);

export const log = electronLog;

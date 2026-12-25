import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type Koffi from 'koffi';
import { log } from '../log';

/**
 * Which programs keep files of a folder open (why Windows refuses to rename it), through the Restart Manager
 * (rstrtmgr.dll, what installers use to name the programs to close). It only sees open files and loaded programs,
 * not a process that merely works in the folder (its current directory) or an Explorer window on it.
 */

export interface Holder {
  pid: number;
  name: string;
}

/** Files looked at: the walk is breadth first, so the files nearest the top come first. */
const MAX_FILES = 20_000;
const BATCH = 1_000;
const BUDGET_MS = 6_000;
const ERROR_MORE_DATA = 234;

interface RestartManager {
  holders(files: string[][]): Holder[];
}

let cached: RestartManager | null | undefined;

function restartManager(): RestartManager | null {
  if (cached !== undefined) return cached;
  cached = null;
  if (process.platform !== 'win32') return null;
  try {
    // Loaded lazily: a missing native binary only means the names aren't known.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const koffi = require('koffi') as typeof Koffi;
    const rm = koffi.load('rstrtmgr.dll');
    const INFO = koffi.struct('ATELIER_RM_PROCESS_INFO', {
      pid: 'uint32',
      startLow: 'uint32',
      startHigh: 'uint32',
      appName: koffi.array('char16_t', 256, 'String'),
      serviceName: koffi.array('char16_t', 64, 'String'),
      appType: 'int32',
      appStatus: 'uint32',
      sessionId: 'uint32',
      restartable: 'int32',
    });
    const RmStartSession = rm.func(
      'uint32 __stdcall RmStartSession(_Out_ uint32 *session, uint32 flags, void *key)',
    );
    const RmRegisterResources = rm.func(
      'uint32 __stdcall RmRegisterResources(uint32 session, uint32 nFiles, str16 *files, uint32 nApps, void *apps, uint32 nServices, void *services)',
    );
    const RmGetList = rm.func(
      'uint32 __stdcall RmGetList(uint32 session, _Out_ uint32 *needed, _Inout_ uint32 *count, void *info, _Out_ uint32 *reasons)',
    );
    const RmEndSession = rm.func('uint32 __stdcall RmEndSession(uint32 session)');
    const size = koffi.sizeof(INFO);

    cached = {
      holders(batches) {
        const session = [0];
        // CCH_RM_SESSION_KEY (32) wide characters and their terminator.
        if (RmStartSession(session, 0, Buffer.alloc(66)) !== 0) return [];
        try {
          for (const files of batches)
            if (RmRegisterResources(session[0]!, files.length, files, 0, null, 0, null) !== 0) return [];
          let room = 16;
          for (let attempt = 0; attempt < 4; attempt++) {
            const needed = [0];
            const count = [room];
            const buf = Buffer.alloc(size * room);
            const r = RmGetList(session[0]!, needed, count, buf, [0]);
            if (r === ERROR_MORE_DATA) {
              room = needed[0]! + 8;
              continue;
            }
            if (r !== 0) return [];
            const out: Holder[] = [];
            for (let i = 0; i < count[0]!; i++) {
              const info = koffi.decode(buf, i * size, INFO) as { pid: number; appName: string };
              out.push({ pid: info.pid, name: info.appName });
            }
            return out;
          }
          return [];
        } finally {
          RmEndSession(session[0]!);
        }
      },
    };
  } catch (err) {
    log.warn('restart manager unavailable', err);
  }
  return cached;
}

/** The files under `root` (links not followed), breadth first, at most `max`. */
async function filesUnder(root: string, max: number, deadline: number): Promise<string[]> {
  const out: string[] = [];
  let level = [root];
  while (level.length > 0 && out.length < max && Date.now() < deadline) {
    const next: string[] = [];
    for (const dir of level) {
      let items;
      try {
        items = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const item of items) {
        const p = join(dir, item.name);
        if (item.isDirectory()) next.push(p);
        else if (item.isFile()) out.push(p);
        if (out.length >= max) return out;
      }
      if (Date.now() >= deadline) return out;
    }
    level = next;
  }
  return out;
}

/** The programs that have files under `root` open (one entry per process). Empty where it can't tell. */
export async function folderHolders(root: string, max = MAX_FILES): Promise<Holder[]> {
  const rm = restartManager();
  if (!rm) return [];
  try {
    const files = await filesUnder(root, max, Date.now() + BUDGET_MS);
    if (files.length === 0) return [];
    const batches: string[][] = [];
    for (let i = 0; i < files.length; i += BATCH) batches.push(files.slice(i, i + BATCH));
    const seen = new Map<number, Holder>();
    for (const h of rm.holders(batches)) if (!seen.has(h.pid)) seen.set(h.pid, h);
    return [...seen.values()];
  } catch (err) {
    log.warn('folder holders', err);
    return [];
  }
}

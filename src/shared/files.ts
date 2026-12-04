/**
 * The host's files, as a window browses them: the folder picker (to open or create a project on the host) and the
 * explorer panel (browse, send and fetch files of the host, which may be another computer with another OS).
 */

export interface FsRoot {
  path: string;
  name: string;
  kind: 'home' | 'folder' | 'drive';
}

export interface FsEntry {
  name: string;
  path: string;
  dir: boolean;
  hidden: boolean;
  /** With `details`: bytes (0 for folders), last change and whether it is a link (symlink, junction). */
  size?: number;
  mtimeMs?: number;
  link?: boolean;
}

export interface FsListing {
  path: string;
  /** null at a drive's root. */
  parent: string | null;
  entries: FsEntry[];
  /** More entries than shown. */
  truncated: boolean;
  error?: 'missing' | 'denied' | 'invalid';
}

export type MkdirResult = { ok: true; path: string } | { ok: false; error: 'exists' | 'invalid' | 'denied' };

export type RenameResult =
  { ok: true; path: string } | { ok: false; error: 'exists' | 'invalid' | 'denied' | 'busy' | 'missing' };

export interface DeleteResult {
  path: string;
  ok: boolean;
  /** protected: a root, the home folder or an open project's folder (or one that holds it). */
  error?: 'protected' | 'denied' | 'busy' | 'missing' | 'invalid';
}

/** One file or folder inside a walked folder; `rel` always uses '/'. */
export interface FsWalkEntry {
  rel: string;
  dir: boolean;
  size: number;
  mtimeMs: number;
  /** Permission bits (POSIX); 0 when unknown. */
  mode: number;
}

/** A file or a folder with everything under it (links are not followed: they are listed as skipped). */
export interface FsWalk {
  path: string;
  name: string;
  dir: boolean;
  size: number;
  mtimeMs: number;
  mode: number;
  entries: FsWalkEntry[];
  skipped: { rel: string; reason: 'link' | 'denied' }[];
  truncated: boolean;
  error?: 'missing' | 'denied' | 'invalid';
}

/** Where an explorer upload goes on the host (the terminal's uploads go to the uploads folder instead). */
export interface UploadDest {
  dir: string;
  /** new: fail if the name is taken by then; replace: overwrite; keep-both: "name (1).ext". */
  mode: 'new' | 'replace' | 'keep-both';
  mtimeMs?: number;
  /** Permission bits to keep (POSIX hosts only). */
  perm?: number;
}

// ───────────── Transfers (explorer) ─────────────

export type ConflictChoice = 'replace' | 'skip' | 'keep-both';

export interface TransferPlan {
  planId: string;
  kind: 'download' | 'upload';
  /** The folder the items go into (on this computer for downloads, on the host for uploads). */
  dest: string;
  items: { name: string; dir: boolean }[];
  /** Indexes into `items` whose name is already taken at the destination. */
  conflicts: number[];
  files: number;
  bytes: number;
  /** Names the destination can't have, changed (a Linux name on Windows). */
  renamed: { from: string; to: string }[];
  /** Links and unreadable entries left out. */
  skipped: string[];
  /** Windows: some destination paths pass 260 characters (Explorer may not open them). */
  longPaths?: boolean;
  error?: 'space' | 'missing' | 'denied' | 'invalid' | 'too-many';
}

export type TransferState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface Transfer {
  id: string;
  kind: 'download' | 'upload';
  /** What is sent (one name, or "3 items"). */
  label: string;
  dest: string;
  bytes: number;
  done: number;
  files: number;
  filesDone: number;
  current: string | null;
  state: TransferState;
  error?: string;
  /** Files that couldn't be sent (the rest were). */
  failures: { name: string; error: string }[];
  /** Where the result is (the single item, or the destination folder). */
  result: string | null;
  started: number;
}

const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const WIN_BAD = '\\<>:"|?*';

/** A name a file or folder can have on that platform (no separators, nothing Windows refuses). */
export function validName(name: unknown, platform: string): name is string {
  if (typeof name !== 'string') return false;
  const n = name.trim();
  if (!n || n === '.' || n === '..' || n.length > 255) return false;
  if (n.includes('/') || [...n].some((c) => c.charCodeAt(0) < 32)) return false;
  if (platform === 'win32') {
    if ([...n].some((c) => WIN_BAD.includes(c))) return false;
    if (WIN_RESERVED.test(n) || /[. ]$/.test(n)) return false;
  }
  return true;
}

/** @deprecated name kept for the folder picker: see validName. */
export const validFolderName = validName;

/** A name as that platform can store it: what it refuses becomes '_' (a Linux "a:b" is "a_b" on Windows). */
export function safeLocalName(name: string, platform: string): string {
  let n = [...name]
    .map((c) =>
      c.charCodeAt(0) < 32 || c === '/' || (platform === 'win32' && WIN_BAD.includes(c)) ? '_' : c,
    )
    .join('');
  if (platform === 'win32') {
    n = n.replace(/[. ]+$/, '');
    if (WIN_RESERVED.test(n)) n = n.replace(/^([^.]*)/, '$1_');
  }
  if (!n || n === '.' || n === '..') n = '_';
  // 255 is the usual limit (in UTF-16 units on Windows, bytes on Linux: keep it well under).
  if (n.length > 200) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 && n.length - dot <= 16 ? n.slice(dot) : '';
    n = n.slice(0, 200 - ext.length) + ext;
  }
  return n;
}

/** "name (1).ext", "name (2).ext"… until `taken` says no. A folder's name has no extension. */
export function uniqueName(name: string, taken: (n: string) => boolean, dir = false): string {
  if (!taken(name)) return name;
  const dot = dir ? -1 : name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; i < 10_000; i++) {
    const n = `${stem} (${i})${ext}`;
    if (!taken(n)) return n;
  }
  return `${stem} (${Date.now()})${ext}`;
}

/** A set of names as a folder of that platform compares them (Windows ignores case). */
export function nameSet(
  platform: string,
  names: Iterable<string> = [],
): {
  has: (n: string) => boolean;
  add: (n: string) => void;
} {
  const key = (n: string) => (platform === 'win32' ? n.toLowerCase() : n);
  const s = new Set([...names].map(key));
  return { has: (n) => s.has(key(n)), add: (n) => void s.add(key(n)) };
}

/** A path of the host joined in the host's style (the renderer has no node:path, and the host may be another OS). */
export function hostJoin(platform: string, dir: string, name: string): string {
  const sep = platform === 'win32' ? '\\' : '/';
  return dir.endsWith(sep) || (platform === 'win32' && dir.endsWith('/')) ? dir + name : dir + sep + name;
}

/** The last part of a path of the host. */
export function hostBasename(platform: string, path: string): string {
  const parts = (platform === 'win32' ? path.split(/[\\/]/) : path.split('/')).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** True when `path` is `dir` or inside it (in the host's terms: Windows ignores case and takes either slash). */
export function isInside(platform: string, path: string, dir: string): boolean {
  const norm = (p: string) => {
    let n = platform === 'win32' ? p.replace(/\//g, '\\').toLowerCase() : p;
    const sep = platform === 'win32' ? '\\' : '/';
    while (n.length > 1 && n.endsWith(sep) && !/^[a-z]:\\$/i.test(n)) n = n.slice(0, -1);
    return n;
  };
  const p = norm(path);
  const d = norm(dir);
  const sep = platform === 'win32' ? '\\' : '/';
  return p === d || p.startsWith(d.endsWith(sep) ? d : d + sep);
}

/** The folders from the root down to `path`, for breadcrumbs ("C:\\", "Users", "ana"; "\\\\server\\share\\"…). */
export function pathCrumbs(path: string, platform: string): { name: string; path: string }[] {
  if (platform === 'win32') {
    const p = path.replace(/\//g, '\\');
    const out: { name: string; path: string }[] = [];
    let rest: string[];
    let acc: string;
    const unc = /^\\\\([^\\]+)\\([^\\]+)/.exec(p);
    if (unc) {
      // \\server\share (\\wsl.localhost\Ubuntu) is one root: neither part is a folder on its own.
      acc = `\\\\${unc[1]}\\${unc[2]}\\`;
      out.push({ name: unc[2]!, path: acc });
      rest = p.slice(unc[0].length).split('\\').filter(Boolean);
    } else {
      const parts = p.split('\\').filter(Boolean);
      if (parts.length === 0) return [];
      acc = `${parts[0]}\\`;
      out.push({ name: parts[0]!, path: acc });
      rest = parts.slice(1);
    }
    for (const part of rest) {
      acc = acc.endsWith('\\') ? acc + part : `${acc}\\${part}`;
      out.push({ name: part, path: acc });
    }
    return out;
  }
  const parts = path.split('/').filter(Boolean);
  const out = [{ name: '/', path: '/' }];
  let acc = '';
  for (const p of parts) {
    acc += '/' + p;
    out.push({ name: p, path: acc });
  }
  return out;
}

/** "1.2 MB" (decimal units, like the file managers of both systems). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return `${n} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = -1;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** Explorer temporaries: a file being written on the host or here (hidden from listings). */
export const PART_RE = /\.atelier-part(-[0-9a-f]+)?$/;

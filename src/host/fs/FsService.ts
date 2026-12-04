import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  statfs,
  utimes,
  type FileHandle,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { PASTE_IMAGE_TTL_DAYS } from '@shared/constants';
import type {
  DeleteResult,
  FsEntry,
  FsListing,
  FsRoot,
  FsWalk,
  FsWalkEntry,
  MkdirResult,
  RenameResult,
  UploadDest,
} from '@shared/files';
import { isInside, PART_RE, uniqueName, validName } from '@shared/files';
import { log } from '../log';

/** A listing shows at most this many entries (a huge folder is cut, and says so). */
const LIST_MAX = 2000;
/** Uploads into the uploads folder (a terminal's drop or paste); the explorer's have no limit. */
const UPLOAD_MAX_BYTES = 512 * 1024 * 1024;
const UPLOAD_MAX_OPEN = 16;
export const CHUNK_MAX_BYTES = 1024 * 1024;
/** An upload with no chunk for this long is dropped (the window that sent it went away). */
const UPLOAD_IDLE_MS = 60_000;
/** A folder sent or fetched whole lists at most this many entries. */
const WALK_MAX = 100_000;
/** An explorer temporary left by a host that went down mid-upload is removed after this long. */
const PART_STALE_MS = 24 * 3_600_000;
/** Windows' own folders at a drive's root: not where projects live. */
const SYSTEM = /^(\$recycle\.bin|system volume information|\$windows\.~(bt|ws)|recovery|config\.msi)$/i;

interface Upload {
  /** Aborts the upload when no chunk came for a while (the window that sent it went away). */
  idle: NodeJS.Timeout;
  file: FileHandle;
  /** Where the bytes are written: the final file (uploads folder) or a temporary beside it (explorer). */
  path: string;
  size: number;
  written: number;
  /** Explorer uploads: the folder, the name it should get and how. */
  dest?: UploadDest & { name: string };
}

/**
 * The host's folders and files as a window (this computer's or a remote one) sees them: browsing to open or create
 * projects, the explorer panel (list, rename, delete, send and fetch files), and files a remote window drops or
 * pastes into a terminal (they land in the host's uploads folder).
 */
export class FsService {
  private readonly uploads = new Map<string, Upload>();

  constructor(
    private readonly uploadsDir: string,
    /** Folders of the open projects: never deleted from the explorer. */
    private readonly projectPaths: () => string[] = () => [],
  ) {}

  roots(): FsRoot[] {
    const home = homedir();
    const out: FsRoot[] = [{ path: home, name: basename(home) || home, kind: 'home' }];
    const desktop = join(home, 'Desktop');
    if (existsSync(desktop)) out.push({ path: desktop, name: 'Desktop', kind: 'folder' });
    if (process.platform === 'win32') {
      // A: and B: are floppy letters: probing an empty one can stall.
      for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
        const p = `${l}:\\`;
        if (existsSync(p)) out.push({ path: p, name: `${l}:`, kind: 'drive' });
      }
    } else out.push({ path: '/', name: '/', kind: 'drive' });
    return out;
  }

  async list(
    dir: string,
    opts: { files?: boolean; hidden?: boolean; filter?: string; details?: boolean } = {},
  ): Promise<FsListing> {
    if (typeof dir !== 'string' || !dir)
      return { path: '', parent: null, entries: [], truncated: false, error: 'invalid' };
    const path = resolve(dir);
    const root = parse(path).root;
    const parent = path === root ? null : dirname(path);
    let names: { name: string; dir: boolean; link: boolean }[];
    try {
      names = (await readdir(path, { withFileTypes: true })).map((d) => ({
        name: d.name,
        dir: d.isDirectory() || (d.isSymbolicLink() && isDir(join(path, d.name))),
        link: d.isSymbolicLink(),
      }));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return {
        path,
        parent,
        entries: [],
        truncated: false,
        error: code === 'ENOENT' ? 'missing' : code === 'ENOTDIR' ? 'invalid' : 'denied',
      };
    }
    const entries: FsEntry[] = names
      .filter((n) => opts.files || n.dir)
      // Explorer temporaries (a file being sent) aren't files of the user yet.
      .filter((n) => !PART_RE.test(n.name))
      .map((n) => ({
        name: n.name,
        path: join(path, n.name),
        dir: n.dir,
        hidden: n.name.startsWith('.') || (path === root && SYSTEM.test(n.name)),
        ...(opts.details ? { link: n.link } : {}),
      }))
      .filter((e) => opts.hidden || !e.hidden)
      // Narrowed on the host, before the cap: a folder with thousands of entries still finds the one asked for.
      .filter((e) => !opts.filter || e.name.toLowerCase().includes(String(opts.filter).toLowerCase()))
      .sort((a, b) =>
        a.dir !== b.dir
          ? a.dir
            ? -1
            : 1
          : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
      );
    const shown = entries.slice(0, LIST_MAX);
    if (opts.details) await addDetails(shown);
    return { path, parent, entries: shown, truncated: entries.length > LIST_MAX };
  }

  async mkdir(parent: string, name: string): Promise<MkdirResult> {
    if (typeof parent !== 'string' || !parent || !validName(name, process.platform))
      return { ok: false, error: 'invalid' };
    const path = join(resolve(parent), name.trim());
    if (existsSync(path)) return { ok: false, error: 'exists' };
    try {
      await mkdir(path);
      return { ok: true, path };
    } catch (err) {
      log.warn('mkdir', path, err);
      return { ok: false, error: 'denied' };
    }
  }

  // ───────────── Explorer: rename, delete, exists, walk, read, free ─────────────

  /** A new name in the same folder (a case-only change is allowed on Windows). */
  async rename(path: string, newName: string): Promise<RenameResult> {
    if (!absolute(path) || !validName(newName, process.platform)) return { ok: false, error: 'invalid' };
    const from = resolve(path);
    if (from === parse(from).root) return { ok: false, error: 'invalid' };
    const to = join(dirname(from), newName.trim());
    if (to === from) return { ok: true, path: to };
    const caseOnly = process.platform === 'win32' && to.toLowerCase() === from.toLowerCase();
    if (!existsSync(from)) return { ok: false, error: 'missing' };
    if (!caseOnly && existsSync(to)) return { ok: false, error: 'exists' };
    try {
      await retry(() => rename(from, to));
      return { ok: true, path: to };
    } catch (err) {
      log.warn('rename', from, to, err);
      return { ok: false, error: errorOf(err) };
    }
  }

  /** Deletes for good (the host has no recycle bin of its own); roots, home and open projects are refused. */
  async remove(paths: string[]): Promise<DeleteResult[]> {
    const list = (Array.isArray(paths) ? paths : []).slice(0, 1000);
    const out: DeleteResult[] = [];
    for (const raw of list) {
      if (!absolute(raw)) {
        out.push({ path: String(raw), ok: false, error: 'invalid' });
        continue;
      }
      const path = resolve(raw);
      if (this.isProtected(path)) {
        out.push({ path, ok: false, error: 'protected' });
        continue;
      }
      try {
        await lstat(path);
      } catch {
        out.push({ path, ok: false, error: 'missing' });
        continue;
      }
      try {
        // A link is removed, never what it points to (rm doesn't follow links).
        await rm(path, { recursive: true, force: false, maxRetries: 3, retryDelay: 200 });
        out.push({ path, ok: true });
      } catch (err) {
        log.warn('delete', path, err);
        const e = errorOf(err);
        out.push({ path, ok: false, error: e === 'exists' ? 'denied' : e });
      }
    }
    return out;
  }

  private isProtected(path: string): boolean {
    const p = process.platform;
    if (path === parse(path).root) return true;
    const same = (a: string, b: string) => isInside(p, a, b) && isInside(p, b, a);
    if (same(path, homedir())) return true;
    if (this.roots().some((r) => same(path, r.path))) return true;
    if (isInside(p, this.uploadsDir, path)) return true;
    // An open project's folder, or one that holds it (its terminals work there).
    return this.projectPaths().some((proj) => isInside(p, proj, path));
  }

  /** Whether each name is taken in `dir` (as the host's file system compares names). */
  exists(dir: string, names: string[]): boolean[] {
    if (!absolute(dir) || !Array.isArray(names)) return [];
    const d = resolve(dir);
    const plain = (n: unknown): n is string =>
      typeof n === 'string' && !!n && !n.includes('/') && !(process.platform === 'win32' && n.includes('\\'));
    return names.slice(0, 10_000).map((n) => plain(n) && n !== '.' && n !== '..' && existsSync(join(d, n)));
  }

  /** A file, or a folder with everything under it (links aren't followed inside it, so no loop). */
  walk(path: string): Promise<FsWalk> {
    return walkTree(path);
  }

  /**
   * Part of a file, base64 (stateless: nothing stays open between reads). Throws 'changed' when the file isn't the
   * one the transfer started with (its size or last change differ), 'missing' or 'denied'.
   */
  async read(
    path: string,
    offset: number,
    length: number,
    expect?: { size: number; mtimeMs: number },
  ): Promise<string> {
    if (
      !absolute(path) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0
    )
      throw new Error('invalid');
    let f: FileHandle;
    try {
      f = await open(resolve(path), 'r');
    } catch (err) {
      throw new Error(errorOf(err) === 'missing' ? 'missing' : 'denied', { cause: err });
    }
    try {
      const s = await f.stat();
      if (expect && (s.size !== expect.size || Math.floor(s.mtimeMs) !== Math.floor(expect.mtimeMs)))
        throw new Error('changed');
      const n = Math.min(length, CHUNK_MAX_BYTES, Math.max(0, s.size - offset));
      const buf = Buffer.alloc(n);
      let got = 0;
      while (got < n) {
        const { bytesRead } = await f.read(buf, got, n - got, offset + got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      return buf.subarray(0, got).toString('base64');
    } finally {
      await f.close();
    }
  }

  /** Bytes free on the disk of `dir` (-1: unknown). */
  async free(dir: string): Promise<number> {
    if (!absolute(dir)) return -1;
    try {
      const s = await statfs(resolve(dir));
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return -1;
    }
  }

  // ───────────── Uploads (a terminal's drop or paste; the explorer's, into a folder) ─────────────

  /**
   * Starts a file: in the uploads folder (a terminal's drop or paste, up to 512 MiB), or with `dest` into a folder of
   * the host (the explorer, no limit but the disk's), written beside it as a temporary until it is complete.
   */
  async uploadBegin(name: string, size: number, dest?: UploadDest): Promise<{ id: string; path: string }> {
    if (typeof name !== 'string' || !Number.isSafeInteger(size) || size < 0) throw new Error('invalid');
    if (!dest && size > UPLOAD_MAX_BYTES) throw new Error('file too large');
    if (this.uploads.size >= UPLOAD_MAX_OPEN) throw new Error('too many uploads');
    const id = randomBytes(8).toString('hex');
    if (dest) {
      if (!absolute(dest.dir) || !['new', 'replace', 'keep-both'].includes(dest.mode))
        throw new Error('invalid');
      if (!validName(name, process.platform)) throw new Error('invalid name');
      const dir = resolve(dest.dir);
      if (!isDir(dir)) throw new Error('missing');
      const final = name.trim();
      if (dest.mode === 'new' && existsSync(join(dir, final))) throw new Error('exists');
      const free = await this.free(dir);
      if (free >= 0 && free < size) throw new Error('space');
      await this.dropStaleParts(dir);
      // Hidden on Linux (a dot name), named so the listing leaves it out, short enough for any file system.
      const path = join(dir, `.${final.slice(0, 80)}.atelier-part-${id}`);
      let file: FileHandle;
      try {
        file = await open(path, 'w');
      } catch (err) {
        throw new Error(errorOf(err) === 'missing' ? 'missing' : 'denied', { cause: err });
      }
      this.uploads.set(id, {
        file,
        path,
        size,
        written: 0,
        idle: this.idleTimer(id),
        dest: { ...dest, dir, name: final },
      });
      return { id, path: join(dir, final) };
    }
    // Its own folder per upload: the original name stays (a script finds it by name), nothing collides.
    // The sender may be another OS: both separators end the folder part, whatever this host uses.
    const safe =
      [...(name.split(/[\\/]/).pop() ?? '')]
        .map((c) => (c.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(c) ? '_' : c))
        .join('')
        .replace(/[. ]+$/, '')
        .slice(0, 120) || 'file';
    const folder = join(this.uploadsDir, `${Date.now()}-${randomBytes(4).toString('hex')}`);
    await mkdir(folder, { recursive: true });
    const path = join(folder, safe);
    this.uploads.set(id, { file: await open(path, 'w'), path, size, written: 0, idle: this.idleTimer(id) });
    return { id, path };
  }

  /** A chunk; with `offset` it goes there (several chunks of one file may be in flight at once). */
  async uploadChunk(id: string, base64: string, offset?: number): Promise<void> {
    const u = this.uploads.get(id);
    if (!u || typeof base64 !== 'string') throw new Error('no such upload');
    const data = Buffer.from(base64, 'base64');
    const pos = offset ?? u.written;
    if (
      !Number.isSafeInteger(pos) ||
      pos < 0 ||
      data.length > CHUNK_MAX_BYTES ||
      pos + data.length > u.size ||
      u.written + data.length > u.size
    ) {
      await this.abort(id);
      throw new Error('upload larger than announced');
    }
    clearTimeout(u.idle);
    u.idle = this.idleTimer(id);
    await u.file.write(data, 0, data.length, pos);
    u.written += data.length;
  }

  /** Resolves to the file's path on the host (for the explorer, the name it got: "a (1).txt" with keep-both). */
  async uploadEnd(id: string): Promise<string> {
    const u = this.uploads.get(id);
    if (!u) throw new Error('no such upload');
    this.uploads.delete(id);
    clearTimeout(u.idle);
    await u.file.close();
    if (u.written !== u.size) {
      await this.discard(u);
      throw new Error('upload incomplete');
    }
    if (!u.dest) return u.path;
    const { dir, name, mode, mtimeMs, perm } = u.dest;
    let target = join(dir, name);
    try {
      if (mode === 'keep-both')
        target = join(
          dir,
          uniqueName(name, (n) => existsSync(join(dir, n))),
        );
      else if (existsSync(target)) {
        if (mode === 'new') throw new Error('exists');
        // A file doesn't replace a folder (rename would fail, or worse on some systems).
        if (isDir(target)) throw new Error('exists');
      }
      await retry(() => rename(u.path, target));
    } catch (err) {
      await this.discard(u);
      throw err instanceof Error && ['exists'].includes(err.message) ? err : new Error(errorOf(err));
    }
    if (Number.isFinite(mtimeMs) && mtimeMs! > 0) {
      const t = new Date(mtimeMs!);
      await utimes(target, t, t).catch(() => undefined);
    }
    if (process.platform !== 'win32' && Number.isInteger(perm) && perm! > 0)
      await chmod(target, perm! & 0o777).catch(() => undefined);
    return target;
  }

  /** The sender gave up (cancelled): what was written goes. */
  async uploadAbort(id: string): Promise<void> {
    await this.abort(id);
  }

  private async abort(id: string): Promise<void> {
    const u = this.uploads.get(id);
    if (!u) return;
    this.uploads.delete(id);
    clearTimeout(u.idle);
    await u.file.close().catch(() => undefined);
    await this.discard(u).catch(() => undefined);
  }

  /** Removes what an unfinished upload wrote: its own folder in uploads, or only its temporary in the user's folder. */
  private async discard(u: Upload): Promise<void> {
    if (u.dest) await rm(u.path, { force: true });
    else await rm(dirname(u.path), { recursive: true, force: true });
  }

  /** Explorer temporaries a host that went down mid-upload left in that folder. */
  private async dropStaleParts(dir: string): Promise<void> {
    try {
      const now = Date.now();
      for (const n of await readdir(dir)) {
        if (!PART_RE.test(n) || !n.startsWith('.')) continue;
        const p = join(dir, n);
        const open = [...this.uploads.values()].some((u) => u.path === p);
        if (!open && now - (await stat(p)).mtimeMs > PART_STALE_MS) await rm(p, { force: true });
      }
    } catch {
      /* best effort */
    }
  }

  private idleTimer(id: string): NodeJS.Timeout {
    const t = setTimeout(() => void this.abort(id), UPLOAD_IDLE_MS);
    t.unref?.();
    return t;
  }

  /** Uploads are kept as long as pasted images (they may still be referenced in a prompt). */
  cleanup(now = Date.now()): void {
    if (!existsSync(this.uploadsDir)) return;
    const ttl = PASTE_IMAGE_TTL_DAYS * 86_400_000;
    for (const name of readdirSync(this.uploadsDir)) {
      const p = join(this.uploadsDir, name);
      try {
        if (now - statSync(p).mtimeMs > ttl) rmSync(p, { recursive: true, force: true });
      } catch {
        /* in use */
      }
    }
  }
}

/**
 * A file, or a folder with everything under it (links aren't followed inside it, so no loop). Used by the host for
 * the explorer's downloads and by main for its uploads (this computer's folders).
 */
export async function walkTree(path: string): Promise<FsWalk> {
  const base = {
    path: String(path),
    name: '',
    dir: false,
    size: 0,
    mtimeMs: 0,
    mode: 0,
    entries: [] as FsWalkEntry[],
    skipped: [] as FsWalk['skipped'],
    truncated: false,
  };
  if (!absolute(path)) return { ...base, error: 'invalid' };
  const root = resolve(path);
  let s;
  try {
    // The item itself is followed (a link chosen on its own is sent with what it points to).
    s = await stat(root);
  } catch (err) {
    return {
      ...base,
      path: root,
      error: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'denied',
    };
  }
  const top = {
    ...base,
    path: root,
    name: basename(root) || root,
    dir: s.isDirectory(),
    size: s.isDirectory() ? 0 : s.size,
    mtimeMs: s.mtimeMs,
    mode: s.mode & 0o777,
  };
  if (!top.dir) return s.isFile() ? top : { ...top, error: 'invalid' };
  const queue: string[] = [''];
  while (queue.length) {
    const rel = queue.shift()!;
    let dirents;
    try {
      dirents = await readdir(rel ? join(root, rel) : root, { withFileTypes: true });
    } catch {
      if (rel) top.skipped.push({ rel, reason: 'denied' });
      else return { ...top, error: 'denied' };
      continue;
    }
    for (const d of dirents) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (PART_RE.test(d.name)) continue;
      if (d.isSymbolicLink()) {
        top.skipped.push({ rel: r, reason: 'link' });
        continue;
      }
      if (!d.isDirectory() && !d.isFile()) {
        top.skipped.push({ rel: r, reason: 'denied' });
        continue;
      }
      if (top.entries.length >= WALK_MAX) {
        top.truncated = true;
        return top;
      }
      try {
        const st = await lstat(join(root, r));
        top.entries.push({
          rel: r,
          dir: st.isDirectory(),
          size: st.isDirectory() ? 0 : st.size,
          mtimeMs: st.mtimeMs,
          mode: st.mode & 0o777,
        });
        if (st.isDirectory()) queue.push(r);
      } catch {
        top.skipped.push({ rel: r, reason: 'denied' });
      }
    }
  }
  return top;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function absolute(p: unknown): p is string {
  return typeof p === 'string' && !!p && !p.includes('\0') && isAbsolute(p);
}

/** Size, last change of each entry (a few at a time: a folder of thousands shouldn't open thousands of handles). */
async function addDetails(entries: FsEntry[]): Promise<void> {
  for (let i = 0; i < entries.length; i += 64) {
    await Promise.all(
      entries.slice(i, i + 64).map(async (e) => {
        try {
          const s = await stat(e.path).catch(() => lstat(e.path));
          e.size = e.dir ? 0 : s.size;
          e.mtimeMs = s.mtimeMs;
        } catch {
          /* gone or unreadable: shown without details */
        }
      }),
    );
  }
}

/** Windows: an antivirus or the indexer may hold a new file for a moment. */
async function retry<T>(fn: () => Promise<T>, times = 4): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (i >= times - 1 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) throw err;
      await new Promise((r) => setTimeout(r, 150 * (i + 1)));
    }
  }
}

function errorOf(err: unknown): 'missing' | 'denied' | 'busy' | 'exists' {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
  if (code === 'EEXIST' || code === 'ENOTEMPTY') return 'exists';
  if (code === 'EBUSY' || (code === 'EPERM' && process.platform === 'win32')) return 'busy';
  return 'denied';
}

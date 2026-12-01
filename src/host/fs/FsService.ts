import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { mkdir, open, readdir, rm, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { PASTE_IMAGE_TTL_DAYS } from '@shared/constants';
import type { FsEntry, FsListing, FsRoot, MkdirResult } from '@shared/files';
import { validFolderName } from '@shared/files';
import { log } from '../log';

/** A listing shows at most this many entries (a huge folder is cut, and says so). */
const LIST_MAX = 2000;
const UPLOAD_MAX_BYTES = 512 * 1024 * 1024;
const UPLOAD_MAX_OPEN = 16;
const CHUNK_MAX_BYTES = 1024 * 1024;
/** An upload with no chunk for this long is dropped (the window that sent it went away). */
const UPLOAD_IDLE_MS = 60_000;
/** Windows' own folders at a drive's root: not where projects live. */
const SYSTEM = /^(\$recycle\.bin|system volume information|\$windows\.~(bt|ws)|recovery|config\.msi)$/i;

interface Upload {
  /** Aborts the upload when no chunk came for a while (the window that sent it went away). */
  idle: NodeJS.Timeout;
  file: FileHandle;
  path: string;
  size: number;
  written: number;
}

/**
 * The host's folders as a window (this computer's or a remote one) browses them to open or create projects, and
 * files a remote window drops or pastes into a terminal (they land in the host's uploads folder).
 */
export class FsService {
  private readonly uploads = new Map<string, Upload>();

  constructor(private readonly uploadsDir: string) {}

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
    opts: { files?: boolean; hidden?: boolean; filter?: string } = {},
  ): Promise<FsListing> {
    if (typeof dir !== 'string' || !dir)
      return { path: '', parent: null, entries: [], truncated: false, error: 'invalid' };
    const path = resolve(dir);
    const root = parse(path).root;
    const parent = path === root ? null : dirname(path);
    let names: { name: string; dir: boolean }[];
    try {
      names = (await readdir(path, { withFileTypes: true })).map((d) => ({
        name: d.name,
        dir: d.isDirectory() || (d.isSymbolicLink() && isDir(join(path, d.name))),
      }));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return { path, parent, entries: [], truncated: false, error: code === 'ENOENT' ? 'missing' : 'denied' };
    }
    const entries: FsEntry[] = names
      .filter((n) => opts.files || n.dir)
      .map((n) => ({
        name: n.name,
        path: join(path, n.name),
        dir: n.dir,
        hidden: n.name.startsWith('.') || (path === root && SYSTEM.test(n.name)),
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
    return { path, parent, entries: entries.slice(0, LIST_MAX), truncated: entries.length > LIST_MAX };
  }

  async mkdir(parent: string, name: string): Promise<MkdirResult> {
    if (typeof parent !== 'string' || !parent || !validFolderName(name, process.platform))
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

  // ───────────── Uploads (files a remote window drops or pastes) ─────────────

  /** Starts a file in the uploads folder; returns its id and where it will be. */
  async uploadBegin(name: string, size: number): Promise<{ id: string; path: string }> {
    if (typeof name !== 'string' || !Number.isFinite(size) || size < 0 || size > UPLOAD_MAX_BYTES)
      throw new Error('file too large');
    if (this.uploads.size >= UPLOAD_MAX_OPEN) throw new Error('too many uploads');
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
    const id = randomBytes(8).toString('hex');
    this.uploads.set(id, { file: await open(path, 'w'), path, size, written: 0, idle: this.idleTimer(id) });
    return { id, path };
  }

  async uploadChunk(id: string, base64: string): Promise<void> {
    const u = this.uploads.get(id);
    if (!u || typeof base64 !== 'string') throw new Error('no such upload');
    const data = Buffer.from(base64, 'base64');
    if (data.length > CHUNK_MAX_BYTES || u.written + data.length > u.size) {
      await this.abort(id);
      throw new Error('upload larger than announced');
    }
    await u.file.write(data);
    u.written += data.length;
    clearTimeout(u.idle);
    u.idle = this.idleTimer(id);
  }

  async uploadEnd(id: string): Promise<string> {
    const u = this.uploads.get(id);
    if (!u) throw new Error('no such upload');
    this.uploads.delete(id);
    clearTimeout(u.idle);
    await u.file.close();
    if (u.written !== u.size) {
      await rm(dirname(u.path), { recursive: true, force: true });
      throw new Error('upload incomplete');
    }
    return u.path;
  }

  private async abort(id: string): Promise<void> {
    const u = this.uploads.get(id);
    if (!u) return;
    this.uploads.delete(id);
    clearTimeout(u.idle);
    await u.file.close().catch(() => undefined);
    await rm(dirname(u.path), { recursive: true, force: true }).catch(() => undefined);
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

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

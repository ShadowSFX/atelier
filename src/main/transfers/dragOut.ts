import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeLocalName } from '@shared/files';

/**
 * Files of a remote host up to this size are fetched ahead when selected, so they can be dragged out (a click must not
 * cost much of the link: larger ones are downloaded when dropped outside the window).
 */
export const DRAG_MAX_BYTES = 8 * 1024 * 1024;
/** What the drag cache keeps at most (the oldest go first). */
const CACHE_MAX_BYTES = 256 * 1024 * 1024;

interface Req {
  path: string;
  size: number;
  mtimeMs: number;
}

/**
 * Dragging a file of a remote host out of the window: the system's drag needs a file of this computer the moment it
 * starts, so a selected small file is fetched ahead into a temporary folder (removed on quit) and that copy is dragged.
 */
export class DragCache {
  private readonly dir = join(tmpdir(), `atelier-drag-${process.pid}`);
  private readonly files = new Map<string, { path: string; size: number }>();
  private readonly pending = new Map<string, Promise<boolean>>();
  private bytes = 0;
  /** Bumped by clear(): a fetch that ends after it is thrown away. */
  private gen = 0;

  constructor(
    private readonly fetch: (
      src: string,
      target: string,
      meta: { size: number; mtimeMs: number },
    ) => Promise<void>,
    private readonly hostName: (path: string) => string,
  ) {}

  private key(r: Req): string {
    return `${r.path}\0${r.size}\0${Math.floor(r.mtimeMs)}`;
  }

  /** The local copy, when it is ready (and still the same file). */
  get(r: Req): string | null {
    return this.files.get(this.key(r))?.path ?? null;
  }

  /** Resolves true once the copy is ready. */
  prefetch(r: Req): Promise<boolean> {
    if (typeof r?.path !== 'string' || !Number.isSafeInteger(r.size) || r.size < 0 || r.size > DRAG_MAX_BYTES)
      return Promise.resolve(false);
    const key = this.key(r);
    if (this.files.has(key)) return Promise.resolve(true);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const target = join(
      this.dir,
      randomBytes(4).toString('hex'),
      safeLocalName(this.hostName(r.path), process.platform),
    );
    const gen = this.gen;
    const job = mkdir(join(target, '..'), { recursive: true })
      .then(() => this.fetch(r.path, target, { size: r.size, mtimeMs: r.mtimeMs }))
      .then(() => {
        if (gen !== this.gen) {
          rmSync(join(target, '..'), { recursive: true, force: true });
          return false;
        }
        this.files.set(key, { path: target, size: r.size });
        this.bytes += r.size;
        this.evict();
        return this.files.has(key);
      })
      .catch(() => false)
      .finally(() => this.pending.delete(key));
    this.pending.set(key, job);
    return job;
  }

  private evict(): void {
    for (const [k, f] of this.files) {
      if (this.bytes <= CACHE_MAX_BYTES) break;
      this.files.delete(k);
      this.bytes -= f.size;
      rmSync(join(f.path, '..'), { recursive: true, force: true });
    }
  }

  /** Another host (or quitting): the copies go. */
  clear(): void {
    this.gen++;
    this.files.clear();
    this.bytes = 0;
    rmSync(this.dir, { recursive: true, force: true });
  }
}

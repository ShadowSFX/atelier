import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, open, rename, rm, statfs, utimes, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ConflictChoice, FsWalk, Transfer, TransferPlan, UploadDest } from '@shared/files';
import { hostJoin, nameSet, safeLocalName, uniqueName, validName } from '@shared/files';
import type { HostInvoke } from '@shared/ipc';
import { walkTree } from '../../host/fs/FsService';

/** Bytes per chunk: 1 MiB is ~1.4 MB of base64, well under the remote link's 8 MiB message. */
export const CHUNK = 1024 * 1024;
/** Chunks of one file in flight at once (hides the link's latency; the host allows 64 calls in flight). */
const IN_FLIGHT = 4;
/** A plan not started within this long is forgotten. */
const PLAN_TTL_MS = 5 * 60_000;
/** Progress events at most this often per transfer. */
const EMIT_MS = 200;
/** Finished transfers kept in the list. */
const KEEP_FINISHED = 30;
const MAX_FAILURES = 100;

type Call = <K extends keyof HostInvoke>(
  channel: K,
  args: Parameters<HostInvoke[K]>,
) => Promise<Awaited<ReturnType<HostInvoke[K]>>>;

export interface TransferDeps {
  /** The window's host (this computer's or the remote one), as HostRouter routes it. */
  call: Call;
  /** The window works on this computer: copies, no base64. */
  isLocal: () => boolean;
  /** The host's OS (names it can't have, how it joins paths). */
  hostPlatform: () => string;
  /** This computer's Downloads folder. */
  downloadsDir: () => string;
  emit: (t: Transfer) => void;
  /** This computer's OS (tests pass another one). */
  platform?: string;
}

/** One file or folder under an item, in the order to create them (a folder before what is inside it). */
interface PlanChild {
  /** Where it is, relative to the item's source ('/' separated). */
  srcRel: string;
  /** The names it gets at the destination, folder by folder. */
  destParts: string[];
  dir: boolean;
  size: number;
  mtimeMs: number;
  mode: number;
}

interface PlanItem {
  src: string;
  name: string;
  dir: boolean;
  size: number;
  mtimeMs: number;
  mode: number;
  children: PlanChild[];
}

interface Plan {
  view: TransferPlan;
  items: PlanItem[];
  created: number;
}

interface Running {
  t: Transfer;
  cancelled: boolean;
  /** Uploads open on the host (aborted on cancel). */
  uploads: Set<string>;
  lastEmit: number;
}

class Cancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

/** Errors that end the whole transfer (the link went away), not just one file. */
const FATAL = new Set(['disconnected', 'reconnecting', 'timeout']);
const KNOWN = new Set(['exists', 'invalid', 'denied', 'busy', 'missing', 'space', 'changed', 'protected']);

/**
 * The explorer's transfers between this computer and the window's host: fetching files and folders of the host into
 * this computer's Downloads/<project>, and sending files and folders of this computer into a folder of the host. Each
 * starts as a plan (names the destination can't have, conflicts, space), the user answers the conflicts, then it runs
 * (one transfer at a time, a few chunks of a file in flight). Byte for byte: line ends are never touched.
 */
export class TransferManager {
  private readonly plans = new Map<string, Plan>();
  private readonly running = new Map<string, Running>();
  private list: Transfer[] = [];
  private queue: Promise<void> = Promise.resolve();
  private readonly platform: string;

  constructor(private readonly deps: TransferDeps) {
    this.platform = deps.platform ?? process.platform;
  }

  transfers(): Transfer[] {
    return this.list.map((t) => ({ ...t }));
  }

  clearFinished(): Transfer[] {
    this.list = this.list.filter((t) => t.state === 'queued' || t.state === 'running');
    return this.transfers();
  }

  // ───────────── Plans ─────────────

  /** Fetching items of the host into Downloads/<folderName>. */
  async planDownload(paths: string[], folderName: string): Promise<TransferPlan> {
    this.forgetOldPlans();
    const list = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p).slice(0, 1000);
    const dest = join(
      this.deps.downloadsDir(),
      safeLocalName(String(folderName || 'Atelier').trim() || 'Atelier', this.platform),
    );
    const view = emptyPlan('download', dest);
    if (list.length === 0) return { ...view, error: 'invalid' };
    const walks: FsWalk[] = [];
    for (const p of list) {
      const w = await this.deps.call('fs:walk', [p]);
      if (w.error) {
        if (list.length === 1) return { ...view, error: w.error };
        view.skipped.push(w.name || p);
        continue;
      }
      if (w.truncated) return { ...view, error: 'too-many' };
      walks.push(w);
    }
    const items = this.mapNames(walks, this.platform, view);
    view.items = items.map((i) => ({ name: i.name, dir: i.dir }));
    view.conflicts = items.flatMap((i, n) => (existsSync(join(dest, i.name)) ? [n] : []));
    count(view, items);
    if (this.platform === 'win32')
      view.longPaths = items.some(
        (i) =>
          join(dest, i.name).length > 260 ||
          i.children.some((c) => join(dest, i.name, ...c.destParts).length > 260),
      );
    const free = await freeLocal(dest);
    if (free >= 0 && free < view.bytes) view.error = 'space';
    return this.keep(view, items);
  }

  /** Sending items of this computer into a folder of the host. */
  async planUpload(sources: string[], destDir: string): Promise<TransferPlan> {
    this.forgetOldPlans();
    const list = (Array.isArray(sources) ? sources : [])
      .filter((p) => typeof p === 'string' && p)
      .slice(0, 1000);
    const view = emptyPlan('upload', String(destDir ?? ''));
    if (list.length === 0 || typeof destDir !== 'string' || !destDir) return { ...view, error: 'invalid' };
    const walks: FsWalk[] = [];
    for (const p of list) {
      const w = await walkTree(p);
      if (w.error) {
        if (list.length === 1) return { ...view, error: w.error };
        view.skipped.push(w.name || p);
        continue;
      }
      if (w.truncated) return { ...view, error: 'too-many' };
      walks.push(w);
    }
    const hostPlatform = this.deps.hostPlatform();
    const items = this.mapNames(walks, hostPlatform, view);
    view.items = items.map((i) => ({ name: i.name, dir: i.dir }));
    const taken = items.length ? await this.deps.call('fs:exists', [destDir, items.map((i) => i.name)]) : [];
    view.conflicts = items.flatMap((_, n) => (taken[n] ? [n] : []));
    count(view, items);
    const free = await this.deps.call('fs:free', [destDir]);
    if (free >= 0 && free < view.bytes) view.error = 'space';
    return this.keep(view, items);
  }

  /**
   * The names each item and everything inside it get at the destination: what that OS can't store becomes '_', and
   * names only the case tells apart (Linux) get " (1)" where the destination ignores case (Windows).
   */
  private mapNames(walks: FsWalk[], platform: string, view: TransferPlan): PlanItem[] {
    const fix = (name: string) => {
      const ok = validName(name, platform) && name === name.trim() ? name : safeLocalName(name, platform);
      if (ok !== name && view.renamed.length < 50) view.renamed.push({ from: name, to: ok });
      return ok;
    };
    const top = nameSet(platform);
    return walks.map((w) => {
      let name = fix(w.name);
      if (top.has(name)) name = uniqueName(name, (n) => top.has(n), w.dir);
      top.add(name);
      // Per destination folder: the names already given there.
      const folders = new Map<string, ReturnType<typeof nameSet>>();
      /** srcRel of a folder → its destination parts. */
      const destOf = new Map<string, string[]>([['', []]]);
      const children: PlanChild[] = [];
      for (const e of w.entries) {
        const slash = e.rel.lastIndexOf('/');
        const parentRel = slash < 0 ? '' : e.rel.slice(0, slash);
        const parentDest = destOf.get(parentRel);
        if (!parentDest) continue; // its folder was left out
        const key = parentDest.join('/');
        let names = folders.get(key);
        if (!names) folders.set(key, (names = nameSet(platform)));
        let n = fix(e.rel.slice(slash + 1));
        if (names.has(n)) n = uniqueName(n, (x) => names.has(x), e.dir);
        names.add(n);
        const destParts = [...parentDest, n];
        if (e.dir) destOf.set(e.rel, destParts);
        children.push({
          srcRel: e.rel,
          destParts,
          dir: e.dir,
          size: e.size,
          mtimeMs: e.mtimeMs,
          mode: e.mode,
        });
      }
      for (const s of w.skipped) if (view.skipped.length < 200) view.skipped.push(`${w.name}/${s.rel}`);
      return { src: w.path, name, dir: w.dir, size: w.size, mtimeMs: w.mtimeMs, mode: w.mode, children };
    });
  }

  private keep(view: TransferPlan, items: PlanItem[]): TransferPlan {
    if (view.error) return view;
    this.plans.set(view.planId, { view, items, created: Date.now() });
    return view;
  }

  private forgetOldPlans(): void {
    const now = Date.now();
    for (const [id, p] of this.plans) if (now - p.created > PLAN_TTL_MS) this.plans.delete(id);
  }

  // ───────────── Running ─────────────

  /** Starts a plan with the user's choice for each conflict (a conflict without one is skipped). */
  start(planId: string, choices: Record<number, ConflictChoice>): Transfer | null {
    const plan = this.plans.get(planId);
    if (!plan) return null;
    this.plans.delete(planId);
    const { view, items } = plan;
    // One item: its name; several: their count (the window words it).
    const label = items.length === 1 ? items[0]!.name : `${items.length}`;
    const t: Transfer = {
      id: randomBytes(6).toString('hex'),
      kind: view.kind,
      label,
      dest: view.dest,
      bytes: view.bytes,
      done: 0,
      files: view.files,
      filesDone: 0,
      current: null,
      state: 'queued',
      failures: [],
      result: null,
      started: Date.now(),
    };
    const r: Running = { t, cancelled: false, uploads: new Set(), lastEmit: 0 };
    this.running.set(t.id, r);
    // Finished ones are trimmed in finish(); one in progress always stays listed.
    this.list = [...this.list, t];
    this.emit(r, true);
    const resolved = items.map((it, i) => ({
      it,
      choice: (view.conflicts.includes(i) ? validChoice(choices?.[i]) : 'new') as ConflictChoice | 'new',
    }));
    this.queue = this.queue.then(() => this.run(r, resolved));
    return { ...t };
  }

  cancel(id: string): void {
    const r = this.running.get(id);
    if (!r) return;
    r.cancelled = true;
    if (r.t.state === 'queued') this.finish(r, 'cancelled');
  }

  /** Every transfer stops (the window switched to another host: the old link is gone; or quitting). */
  cancelAll(why?: string): number {
    let n = 0;
    for (const r of this.running.values()) {
      if (r.t.state === 'queued' || r.t.state === 'running') n++;
      if (why) r.t.error = why;
      this.cancel(r.t.id);
    }
    this.plans.clear();
    return n;
  }

  private async run(r: Running, items: { it: PlanItem; choice: ConflictChoice | 'new' }[]): Promise<void> {
    if (r.cancelled || r.t.state !== 'queued') return;
    r.t.state = 'running';
    this.emit(r, true);
    const results: string[] = [];
    try {
      for (const { it, choice } of items) {
        if (choice === 'skip') {
          this.skipBytes(r, it);
          continue;
        }
        const out =
          r.t.kind === 'download'
            ? await this.downloadItem(r, it, choice)
            : await this.uploadItem(r, it, choice);
        if (out) results.push(out);
      }
      r.t.result = items.length === 1 ? (results[0] ?? null) : r.t.dest;
      const allFailed = r.t.failures.length > 0 && r.t.filesDone === 0 && r.t.files > 0;
      this.finish(r, allFailed ? 'failed' : 'done', allFailed ? r.t.failures[0]!.error : undefined);
    } catch (err) {
      if (err instanceof Cancelled || r.cancelled) this.finish(r, 'cancelled');
      else this.finish(r, 'failed', reason(err));
    }
  }

  private finish(r: Running, state: Transfer['state'], error?: string): void {
    r.t.state = state;
    r.t.current = null;
    if (error) r.t.error = error;
    this.running.delete(r.t.id);
    for (const id of r.uploads) void this.deps.call('upload:abort', [id]).catch(() => undefined);
    r.uploads.clear();
    this.emit(r, true);
    const finished = this.list.filter((t) => t.state !== 'queued' && t.state !== 'running');
    if (finished.length > KEEP_FINISHED) {
      const drop = new Set(finished.slice(0, finished.length - KEEP_FINISHED).map((t) => t.id));
      this.list = this.list.filter((t) => !drop.has(t.id));
    }
  }

  private skipBytes(r: Running, it: PlanItem): void {
    r.t.bytes -= it.dir ? it.children.reduce((a, c) => a + c.size, 0) : it.size;
    r.t.files -= it.dir ? it.children.filter((c) => !c.dir).length : 1;
  }

  private emit(r: Running, force = false): void {
    const now = Date.now();
    if (!force && now - r.lastEmit < EMIT_MS) return;
    r.lastEmit = now;
    this.deps.emit({ ...r.t, failures: [...r.t.failures] });
  }

  private fail(r: Running, name: string, err: unknown): void {
    if (r.cancelled || err instanceof Cancelled) throw new Cancelled();
    const e = reason(err);
    if (e === 'disconnected') throw new Error('disconnected');
    if (r.t.failures.length < MAX_FAILURES) r.t.failures.push({ name, error: e });
  }

  // ───────────── Downloads (host → this computer) ─────────────

  private async downloadItem(
    r: Running,
    it: PlanItem,
    choice: ConflictChoice | 'new',
  ): Promise<string | null> {
    const dest = r.t.dest;
    await mkdir(dest, { recursive: true });
    let name = it.name;
    // existsSync answers as this computer's file system compares names (Windows ignores case).
    if (choice === 'keep-both') name = uniqueName(name, (n) => existsSync(join(dest, n)), it.dir);
    const target = join(dest, name);
    const replace = choice === 'replace';
    if (!it.dir) {
      try {
        await this.fetchFile(r, it.src, target, it, replace);
        r.t.filesDone++;
        return target;
      } catch (err) {
        this.fail(r, it.name, err);
        return null;
      }
    }
    // A folder: merged into the existing one with "replace", otherwise a new one.
    try {
      await mkdir(target, { recursive: true });
    } catch (err) {
      this.fail(r, it.name, err);
      this.skipBytes(r, it);
      return null;
    }
    const sep = this.deps.hostPlatform() === 'win32' ? '\\' : '/';
    for (const c of it.children) {
      if (r.cancelled) throw new Cancelled();
      const local = join(target, ...c.destParts);
      const remote = it.src + (it.src.endsWith(sep) ? '' : sep) + c.srcRel.split('/').join(sep);
      try {
        if (c.dir) await mkdir(local, { recursive: true });
        else {
          await this.fetchFile(r, remote, local, c, replace);
          r.t.filesDone++;
        }
      } catch (err) {
        this.fail(r, c.srcRel, err);
      }
    }
    return target;
  }

  /**
   * One file of the host into a path of this computer: written beside it as "<name>.atelier-part", renamed when
   * complete (a half file never has the real name), its last change kept.
   */
  private async fetchFile(
    r: Running | null,
    src: string,
    target: string,
    meta: { size: number; mtimeMs: number; mode: number },
    replace: boolean,
  ): Promise<void> {
    if (r) r.t.current = target;
    if (!replace && existsSync(target)) throw new Error('exists');
    const part = `${target}.atelier-part`;
    await mkdir(dirname(target), { recursive: true });
    let f: FileHandle | null = await open(part, 'w');
    let counted = 0;
    try {
      const expect = { size: meta.size, mtimeMs: meta.mtimeMs };
      await pipeline(meta.size, async (offset, length) => {
        if (r?.cancelled) throw new Cancelled();
        const b64 = await this.deps.call('fs:read', [src, offset, length, expect]);
        const buf = Buffer.from(b64, 'base64');
        // Shorter than asked: the file shrank since the plan.
        if (buf.length !== length) throw new Error('changed');
        await f!.write(buf, 0, buf.length, offset);
        counted += buf.length;
        if (r) {
          r.t.done += buf.length;
          this.emit(r);
        }
      });
      await f.close();
      f = null;
      await rename(part, target);
      const t = new Date(meta.mtimeMs);
      if (meta.mtimeMs > 0) await utimes(target, t, t).catch(() => undefined);
      if (this.platform !== 'win32' && this.deps.hostPlatform() !== 'win32' && meta.mode > 0)
        await chmod(target, meta.mode & 0o777).catch(() => undefined);
    } catch (err) {
      if (r) r.t.done -= counted;
      await f?.close().catch(() => undefined);
      await rm(part, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  /** A single small file of the host fetched outside the list (to drag it out of the window). */
  async fetchQuiet(src: string, target: string, meta: { size: number; mtimeMs: number }): Promise<void> {
    await this.fetchFile(null, src, target, { ...meta, mode: 0 }, true);
  }

  // ───────────── Uploads (this computer → host) ─────────────

  private async uploadItem(r: Running, it: PlanItem, choice: ConflictChoice | 'new'): Promise<string | null> {
    const destDir = r.t.dest;
    const hp = this.deps.hostPlatform();
    if (!it.dir) {
      try {
        const out = await this.sendFile(r, it.src, destDir, it.name, it, choice as UploadDest['mode']);
        r.t.filesDone++;
        return out;
      } catch (err) {
        this.fail(r, it.name, err);
        return null;
      }
    }
    let name = it.name;
    if (choice === 'keep-both') name = await this.freeHostName(destDir, name);
    const top = hostJoin(hp, destDir, name);
    const made = await this.deps.call('fs:mkdir', [destDir, name]);
    if (!made.ok && !(made.error === 'exists' && choice === 'replace')) {
      this.fail(r, it.name, new Error(made.error));
      this.skipBytes(r, it);
      return null;
    }
    const mode: UploadDest['mode'] = choice === 'replace' ? 'replace' : 'new';
    for (const c of it.children) {
      if (r.cancelled) throw new Cancelled();
      const parent = c.destParts.slice(0, -1).reduce((acc, p) => hostJoin(hp, acc, p), top);
      const n = c.destParts[c.destParts.length - 1]!;
      try {
        if (c.dir) {
          const m = await this.deps.call('fs:mkdir', [parent, n]);
          if (!m.ok && m.error !== 'exists') throw new Error(m.error);
        } else {
          await this.sendFile(r, join(it.src, ...c.srcRel.split('/')), parent, n, c, mode);
          r.t.filesDone++;
        }
      } catch (err) {
        this.fail(r, c.srcRel, err);
      }
    }
    return top;
  }

  /** "name (n)" free in a folder of the host (asked in one call). */
  private async freeHostName(dir: string, name: string): Promise<string> {
    const candidates = [name];
    for (let i = 1; i <= 50; i++) candidates.push(`${name} (${i})`);
    const taken = await this.deps.call('fs:exists', [dir, candidates]);
    const i = candidates.findIndex((_, n) => !taken[n]);
    return i >= 0 ? candidates[i]! : `${name} (${Date.now()})`;
  }

  /** One file of this computer into a folder of the host; resolves to the path it got there. */
  private async sendFile(
    r: Running,
    src: string,
    dir: string,
    name: string,
    meta: { size: number; mtimeMs: number; mode: number },
    mode: UploadDest['mode'],
  ): Promise<string> {
    if (r.cancelled) throw new Cancelled();
    r.t.current = name;
    if (this.deps.isLocal()) return this.copyLocal(r, src, dir, name, meta, mode);
    const perm = this.platform !== 'win32' && meta.mode > 0 ? meta.mode : undefined;
    const { id } = await this.deps.call('upload:begin', [
      name,
      meta.size,
      { dir, mode, mtimeMs: meta.mtimeMs, ...(perm ? { perm } : {}) },
    ]);
    r.uploads.add(id);
    let counted = 0;
    const f = await open(src, 'r');
    try {
      await pipeline(meta.size, async (offset, length) => {
        if (r.cancelled) throw new Cancelled();
        const buf = Buffer.alloc(length);
        const { bytesRead } = await f.read(buf, 0, length, offset);
        if (bytesRead !== length) throw new Error('changed');
        await this.deps.call('upload:chunk', [id, buf.toString('base64'), offset]);
        counted += length;
        r.t.done += length;
        this.emit(r);
      });
      const out = await this.deps.call('upload:end', [id]);
      r.uploads.delete(id);
      return out;
    } catch (err) {
      r.t.done -= counted;
      r.uploads.delete(id);
      await this.deps.call('upload:abort', [id]).catch(() => undefined);
      throw err;
    } finally {
      await f.close().catch(() => undefined);
    }
  }

  /** The window works on this computer: a plain copy (same rules: a temporary, then the name). */
  private async copyLocal(
    r: Running,
    src: string,
    dir: string,
    name: string,
    meta: { size: number; mtimeMs: number },
    mode: UploadDest['mode'],
  ): Promise<string> {
    let target = join(dir, name);
    if (mode === 'keep-both')
      target = join(
        dir,
        uniqueName(name, (n) => existsSync(join(dir, n))),
      );
    else if (mode === 'new' && existsSync(target)) throw new Error('exists');
    const part = join(dir, `.${name.slice(0, 80)}.atelier-part-${randomBytes(4).toString('hex')}`);
    try {
      await copyFile(src, part);
      if (r.cancelled) throw new Cancelled();
      await rename(part, target);
    } catch (err) {
      await rm(part, { force: true }).catch(() => undefined);
      throw err;
    }
    const t = new Date(meta.mtimeMs);
    if (meta.mtimeMs > 0) await utimes(target, t, t).catch(() => undefined);
    r.t.done += meta.size;
    this.emit(r);
    return target;
  }
}

/** Runs `step` over a file's chunks, a few at a time (each knows its offset: the order they finish in is free). */
async function pipeline(
  size: number,
  step: (offset: number, length: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (next < size && !failed) {
      const offset = next;
      const length = Math.min(CHUNK, size - offset);
      next += length;
      try {
        await step(offset, length);
      } catch (err) {
        failed ??= err;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(IN_FLIGHT, Math.max(1, Math.ceil(size / CHUNK))) }, worker),
  );
  if (failed) throw failed;
}

/** The window's answer for a conflict; anything else skips it (never overwrite on a doubt). */
function validChoice(c: unknown): ConflictChoice {
  return c === 'replace' || c === 'keep-both' ? c : 'skip';
}

function emptyPlan(kind: TransferPlan['kind'], dest: string): TransferPlan {
  return {
    planId: randomBytes(8).toString('hex'),
    kind,
    dest,
    items: [],
    conflicts: [],
    files: 0,
    bytes: 0,
    renamed: [],
    skipped: [],
  };
}

function count(view: TransferPlan, items: PlanItem[]): void {
  for (const i of items) {
    if (i.dir)
      for (const c of i.children) {
        if (!c.dir) {
          view.files++;
          view.bytes += c.size;
        }
      }
    else {
      view.files++;
      view.bytes += i.size;
    }
  }
}

/** Free bytes where `dir` is (or its nearest existing parent: Downloads/<project> may not exist yet). */
async function freeLocal(dir: string): Promise<number> {
  let d = dir;
  for (let i = 0; i < 4; i++) {
    try {
      const s = await statfs(d);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      const up = dirname(d);
      if (up === d) break;
      d = up;
    }
  }
  return -1;
}

/** A short reason the window translates (explorer.err.*), or the message itself. */
export function reason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOSPC') return 'space';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'denied';
  if (code === 'EBUSY') return 'busy';
  if (code === 'ENOENT') return 'missing';
  if (code === 'EEXIST') return 'exists';
  const m = err instanceof Error ? err.message : String(err);
  if (FATAL.has(m)) return 'disconnected';
  if (m === 'invalid name') return 'invalid';
  if (KNOWN.has(m)) return m;
  return m || 'error';
}

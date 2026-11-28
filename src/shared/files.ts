/** The host's folders, as a window browses them (to open or create a project on the host). */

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

const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** A name a new folder can have on that platform (no separators, nothing Windows refuses). */
export function validFolderName(name: unknown, platform: string): name is string {
  if (typeof name !== 'string') return false;
  const n = name.trim();
  if (!n || n === '.' || n === '..' || n.length > 255) return false;
  if (n.includes('/') || [...n].some((c) => c.charCodeAt(0) < 32)) return false;
  if (platform === 'win32') {
    if ([...n].some((c) => '\\<>:"|?*'.includes(c))) return false;
    if (WIN_RESERVED.test(n) || /[. ]$/.test(n)) return false;
  }
  return true;
}

/** The folders from the root down to `path`, for breadcrumbs ("C:\\", "Users", "ana"). */
export function pathCrumbs(path: string, platform: string): { name: string; path: string }[] {
  if (platform === 'win32') {
    const parts = path.replace(/\//g, '\\').split('\\').filter(Boolean);
    const out: { name: string; path: string }[] = [];
    let acc = '';
    parts.forEach((p, i) => {
      acc = i === 0 ? `${p}\\` : acc.endsWith('\\') ? acc + p : `${acc}\\${p}`;
      out.push({ name: i === 0 ? p : p, path: acc });
    });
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

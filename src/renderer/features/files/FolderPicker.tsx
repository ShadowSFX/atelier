import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp16Regular,
  Folder16Regular,
  FolderAdd16Regular,
  Home16Regular,
  HardDrive16Regular,
} from '@fluentui/react-icons';
import { pathCrumbs, type FsListing, type FsRoot } from '@shared/files';
import { Button, cx, IconButton } from '../../components/Button';
import ui from '../../components/ui.module.css';
import { promptDialog, toast, useApp, useT } from '../../state/app';
import { closePicker, folderRoots, listFolder, makeFolder, useFiles } from '../../state/files';
import s from './Files.module.css';

export function FolderPicker() {
  const picker = useFiles((f) => f.picker);
  return picker ? <Picker key={picker.title} title={picker.title} start={picker.start} /> : null;
}

/** The host's folders (another computer's): pick one, or make a new one, to open or create a project there. */
function Picker({ title, start }: { title: string; start: string | null }) {
  const t = useT();
  const host = useApp((a) => a.host);
  const [roots, setRoots] = useState<FsRoot[]>([]);
  const [listing, setListing] = useState<FsListing | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  /** The folder on screen (what the listing is of) and the filter typed over it. */
  const [dir, setDir] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  /** Bumped to list the folder again (after a new folder). */
  const [reload, setReload] = useState(0);
  const latest = useRef(0);
  /** Selected once the next listing arrives (the folder just made). */
  const selectNext = useRef<string | null>(null);

  const looksLikePath = (q: string) => /^([a-z]:[\\/]|[\\/]|~)/i.test(q.trim());
  /** Going somewhere: one listing, of that folder, unfiltered. */
  const go = useCallback((d: string) => {
    setDir(d);
    setQuery('');
  }, []);

  // The one place that lists: the folder, narrowed by the filter (on the host, so a folder with thousands of
  // entries still finds the one asked for). Typing waits a moment; only the newest answer is shown.
  useEffect(() => {
    if (!dir) return;
    const filter = looksLikePath(query) ? '' : query.trim();
    const gen = ++latest.current;
    const run = () =>
      void listFolder(dir, filter).then((l) => {
        if (gen !== latest.current) return;
        setListing(l);
        setSelected(selectNext.current);
        selectNext.current = null;
      });
    if (!filter) return void run();
    const timer = window.setTimeout(run, 150);
    return () => window.clearTimeout(timer);
  }, [dir, query, reload]);

  useEffect(() => {
    void folderRoots().then((r) => {
      setRoots(r);
      go(start ?? r[0]?.path ?? host.home);
    });
  }, [go, start, host.home]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closePicker(null);
      else if (e.key === 'Backspace' && listing?.parent && !(e.target instanceof HTMLInputElement))
        go(listing.parent);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go, listing]);

  const newFolder = async () => {
    if (!listing?.path) return;
    const name = await promptDialog({ title: t('files.newFolderName'), value: '', ok: t('files.newFolder') });
    if (!name) return;
    const r = await makeFolder(listing.path, name);
    if (!r.ok)
      return toast(
        r.error === 'exists'
          ? t('files.exists')
          : r.error === 'invalid'
            ? t('files.invalidName')
            : t('files.denied'),
        'error',
      );
    selectNext.current = r.path;
    setReload((n) => n + 1);
  };

  const path = listing?.path ?? '';
  const choice = selected ?? path;
  const crumbs = path ? pathCrumbs(path, host.platform) : [];
  const chosenName = selected ? selected.split(/[\\/]/).pop() : null;

  return (
    <div className={ui.scrim} onPointerDown={(e) => e.target === e.currentTarget && closePicker(null)}>
      <div className={cx(ui.dialog, s.picker)} role="dialog" aria-modal="true" aria-labelledby="picker-title">
        <div className={s.body}>
          <h2 id="picker-title" className={ui.dialogTitle}>
            {title}
          </h2>
          <span className={ui.muted}>{t('files.pickOn', host.name)}</span>
          <div className={s.roots}>
            {roots.map((r) => (
              <button
                key={r.path}
                type="button"
                className={cx(s.root, path === r.path && s.rootOn)}
                onClick={() => go(r.path)}
              >
                {r.kind === 'drive' ? (
                  <HardDrive16Regular />
                ) : r.kind === 'home' ? (
                  <Home16Regular />
                ) : (
                  <Folder16Regular />
                )}
                {r.name}
              </button>
            ))}
          </div>
          <div className={s.nav}>
            <IconButton
              label={t('files.up')}
              size="sm"
              disabled={!listing?.parent}
              onClick={() => listing?.parent && go(listing.parent)}
            >
              <ArrowUp16Regular />
            </IconButton>
            <nav className={s.crumbs} aria-label={path}>
              {crumbs.map((c, i) => (
                <span key={c.path} style={{ display: 'contents' }}>
                  {i > 0 && <span className={s.sep}>›</span>}
                  <button
                    type="button"
                    className={cx(s.crumb, i === crumbs.length - 1 && s.crumbLast)}
                    onClick={() => go(c.path)}
                  >
                    {c.name}
                  </button>
                </span>
              ))}
            </nav>
            <Button variant="subtle" onClick={() => void newFolder()} disabled={!!listing?.error}>
              <FolderAdd16Regular />
              {t('files.newFolder')}
            </Button>
          </div>
          <input
            className={ui.input}
            value={query}
            placeholder={t('files.filter')}
            aria-label={t('files.filter')}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              const q = query.trim();
              if (looksLikePath(q)) go(q.startsWith('~') ? host.home + q.slice(1) : q);
              else if (listing?.entries.length === 1) go(listing.entries[0]!.path);
            }}
          />
          <div className={s.list} role="listbox" aria-label={path}>
            {listing?.error && (
              <div className={s.note}>
                {listing.error === 'missing' ? t('files.missing') : t('files.denied')}
              </div>
            )}
            {listing && !listing.error && listing.entries.length === 0 && (
              <div className={s.note}>{t('files.empty')}</div>
            )}
            {listing?.entries.map((e) => (
              <button
                key={e.path}
                type="button"
                role="option"
                aria-selected={selected === e.path}
                className={cx(s.row, selected === e.path && s.rowOn)}
                onClick={() => setSelected(e.path)}
                onDoubleClick={() => go(e.path)}
                onKeyDown={(k) => k.key === 'Enter' && (k.preventDefault(), go(e.path))}
              >
                <Folder16Regular className={s.rowIcon} />
                <span className={s.rowName}>{e.name}</span>
              </button>
            ))}
            {listing?.truncated && (
              <div className={s.note}>{t('files.truncated', listing.entries.length)}</div>
            )}
          </div>
        </div>
        <div className={ui.dialogFooter}>
          <span className={s.chosen} title={choice}>
            {choice}
          </span>
          <Button onClick={() => closePicker(null)}>{t('common.cancel')}</Button>
          <Button
            variant="primary"
            disabled={!choice || !!listing?.error}
            onClick={() => closePicker(choice)}
          >
            {chosenName ? t('files.chooseSelected', chosenName) : t('files.choose')}
          </Button>
        </div>
      </div>
    </div>
  );
}

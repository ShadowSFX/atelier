import { create } from 'zustand';
import type { FsListing, FsRoot, MkdirResult } from '@shared/files';
import { api } from '../lib/api';
import { t, toast, useApp } from './app';

interface PickerState {
  /** The folder picker over the host's folders (null: closed). */
  picker: { title: string; start: string | null; resolve: (path: string | null) => void } | null;
}

export const useFiles = create<PickerState>(() => ({ picker: null }));

/**
 * A folder of the window's host: this computer's own dialog when the window works here; on another computer, a
 * picker over that computer's folders (its own dialog would show this computer's).
 */
export function pickHostFolder(title: string, start: string | null = null): Promise<string | null> {
  if (!useApp.getState().host.remote) return api.invoke('dialog:pick-folder', title);
  return new Promise((resolve) => {
    useFiles.getState().picker?.resolve(null);
    useFiles.setState({ picker: { title, start, resolve } });
  });
}

export function closePicker(path: string | null): void {
  const p = useFiles.getState().picker;
  useFiles.setState({ picker: null });
  p?.resolve(path);
}

export const listFolder = (dir: string, filter = ''): Promise<FsListing> =>
  api.invoke('fs:list', dir, filter ? { filter } : {});
export const folderRoots = (): Promise<FsRoot[]> => api.invoke('fs:roots');
export const makeFolder = (parent: string, name: string): Promise<MkdirResult> =>
  api.invoke('fs:mkdir', parent, name);

/** A folder dropped from this computer while the window works on another one: it isn't there. */
export function refuseLocalFolder(): boolean {
  const host = useApp.getState().host;
  if (!host.remote) return false;
  toast(t('files.localFolderRemote', host.name), 'error');
  return true;
}

/** This computer's files as the host sees them (copied there when the window works on another computer). */
export async function filesToHost(paths: string[]): Promise<string[]> {
  const host = useApp.getState().host;
  if (!host.remote || paths.length === 0) return paths;
  toast(t('files.uploading', paths.length, host.name));
  const out: (string | null)[] = await api.invoke('files:to-host', paths).catch(() => paths.map(() => null));
  if (out.some((p) => p === null)) toast(t('files.folderNotSent'), 'error');
  return out.filter((p): p is string => !!p);
}

/**
 * Shows a folder of the host: this computer's file manager here; on another computer (whose file manager isn't on
 * this screen) its folders in the picker, starting there.
 */
export function revealFolder(path: string): void {
  if (!useApp.getState().host.remote) {
    void api
      .invoke('shell:open-path', path)
      .catch(() => 'failed')
      .then((error) => error && toast(t('projects.revealFailed', path), 'error'));
    return;
  }
  void pickHostFolder(useApp.getState().host.name, path);
}

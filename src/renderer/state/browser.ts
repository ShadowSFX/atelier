import { create } from 'zustand';
import type { BrowserCommand, BrowserInput, BrowserTab } from '@shared/browser';
import { api, ptyPort } from '../lib/api';
import { findTerminal, updateTerminal } from './workspace';

export interface BrowserView {
  status: 'starting' | 'open' | 'no-browser' | 'failed' | 'closed';
  detail?: string;
  tabs: BrowserTab[];
  active: string | null;
  /** The last frame of the tab on screen (a data: URL) and the page's size in CSS pixels. */
  frame: { url: string; w: number; h: number } | null;
}

/** Each terminal's browser as this window shows it (open panels only). */
export const useBrowsers = create<Record<string, BrowserView>>(() => ({}));

function patch(id: string, p: Partial<BrowserView>): void {
  useBrowsers.setState((s) => ({ [id]: { ...(s[id] ?? EMPTY), ...p } }));
}
const EMPTY: BrowserView = { status: 'starting', tabs: [], active: null, frame: null };
const unlisten = new Map<string, () => void>();

/** Opens or closes the terminal's browser panel (remembered with the terminal). */
export function toggleBrowser(terminalId: string): void {
  const open = !findTerminal(terminalId)?.terminal.browser?.open;
  updateTerminal(terminalId, open ? { browser: { open: true } } : { browser: undefined });
}

/** The panel is on screen: the host starts the browser if needed and sends its frames here. */
export async function showBrowser(terminalId: string): Promise<void> {
  unlisten.get(terminalId)?.();
  unlisten.set(
    terminalId,
    ptyPort.listenBrowser(terminalId, (f) => {
      if (f.t === 'btabs') {
        if (f.closed) return patch(terminalId, { status: 'closed', tabs: [], active: null, frame: null });
        return patch(terminalId, { tabs: f.tabs, active: f.active });
      }
      const url = `data:image/${f.png ? 'png' : 'jpeg'};base64,${f.data}`;
      const shown = useBrowsers.getState()[terminalId]?.frame;
      // The same image again (PNG frames of an unchanged page are identical): the <img> won't load it again, so
      // it is drawn already; without this the host would wait for it forever.
      if (shown && shown.url === url) {
        if (shown.w !== f.w || shown.h !== f.h) patch(terminalId, { frame: { url, w: f.w, h: f.h } });
        return frameDrawn(terminalId);
      }
      patch(terminalId, { status: 'open', frame: { url, w: f.w, h: f.h } });
    }),
  );
  patch(terminalId, { status: 'starting', detail: undefined });
  const r = await api
    .invoke('browser:open', terminalId)
    .catch((err: unknown) => ({ ok: false as const, error: 'failed' as const, detail: String(err) }));
  if (!r.ok) return patch(terminalId, { status: r.error, ...(r.detail ? { detail: r.detail } : {}) });
  patch(terminalId, { status: 'open', tabs: r.tabs, active: r.active });
}

export function hideBrowser(terminalId: string): void {
  unlisten.get(terminalId)?.();
  unlisten.delete(terminalId);
  void api.invoke('browser:close-view', terminalId).catch(() => undefined);
  useBrowsers.setState((s) => {
    const next = { ...s };
    delete next[terminalId];
    return next;
  }, true);
}

export function browserCommand(terminalId: string, c: BrowserCommand): void {
  void api.invoke('browser:command', terminalId, c).catch(() => undefined);
}

export function browserInput(terminalId: string, ev: BrowserInput): void {
  ptyPort.post({ t: 'binput', id: terminalId, ev });
}

/** The frame on screen was drawn: the host may send the next one. */
export function frameDrawn(terminalId: string): void {
  ptyPort.post({ t: 'bdrawn', id: terminalId });
}

/**
 * Each terminal's own browser on the host (a Chromium of its own, started when first used): its Claude session
 * drives it through chrome-devtools-mcp, the windows show it live and can use it too.
 */

export interface BrowserTab {
  id: string;
  title: string;
  url: string;
}

export interface BrowserState {
  tabs: BrowserTab[];
  /** The tab on screen (null: none open). */
  active: string | null;
}

export type BrowserOpen =
  | ({ ok: true } & BrowserState)
  /** no-browser: no Chrome, Edge or Chromium on the host; failed: it didn't start (message in `detail`). */
  | { ok: false; error: 'no-browser' | 'failed'; detail?: string };

export type BrowserCommand =
  | { kind: 'navigate'; url: string }
  | { kind: 'back' }
  | { kind: 'forward' }
  | { kind: 'reload' }
  | { kind: 'new-tab'; url?: string }
  | { kind: 'close-tab'; id: string }
  | { kind: 'activate'; id: string }
  /** The view's size in CSS pixels and its device pixel ratio: pages lay out for it. */
  | { kind: 'resize'; width: number; height: number; dpr: number };

export type BrowserInput =
  | {
      kind: 'mouse';
      type: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
      x: number;
      y: number;
      button: 'none' | 'left' | 'middle' | 'right';
      buttons: number;
      clickCount: number;
      deltaX?: number;
      deltaY?: number;
      modifiers: number;
    }
  | {
      kind: 'key';
      type: 'keyDown' | 'keyUp' | 'rawKeyDown' | 'char';
      key: string;
      code: string;
      text?: string;
      keyCode: number;
      modifiers: number;
    }
  | { kind: 'text'; text: string };

/** Address bar input → a URL: a host or host:port opens over http, anything else as typed (https assumed). */
export function toUrl(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  if (/^(https?|file|about|data|chrome):/i.test(s)) return s;
  if (/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(s)) return 'http://' + s;
  if (/^[\w.-]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(s) || /^[\w.-]+:\d+(\/|$)/.test(s))
    return (/:\d+/.test(s) ? 'http://' : 'https://') + s;
  return 'https://duckduckgo.com/?q=' + encodeURIComponent(s);
}

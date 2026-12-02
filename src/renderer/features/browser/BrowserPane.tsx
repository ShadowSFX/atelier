import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type WheelEvent } from 'react';
import {
  Add16Regular,
  ArrowClockwise16Regular,
  ArrowLeft16Regular,
  ArrowRight16Regular,
  Dismiss12Regular,
} from '@fluentui/react-icons';
import { Button, cx, IconButton } from '../../components/Button';
import { useApp, useT } from '../../state/app';
import {
  browserCommand,
  browserInput,
  frameDrawn,
  hideBrowser,
  showBrowser,
  useBrowsers,
} from '../../state/browser';
import s from './Browser.module.css';

/** CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
const modifiers = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
  (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const BUTTONS = ['left', 'middle', 'right'] as const;

/**
 * The terminal's own browser, running on the host: what its Claude session sees and drives, shown live and usable
 * here (click, type, scroll, tabs, address).
 */
export function BrowserPane({ terminalId }: { terminalId: string }) {
  const t = useT();
  const host = useApp((a) => a.host);
  const view = useBrowsers((b) => b[terminalId]);
  const viewport = useRef<HTMLDivElement>(null);
  const size = useRef({ width: 0, height: 0 });
  const frameImg = useRef<HTMLImageElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const where = host.remote ? host.name : t('host.local');

  useEffect(() => {
    void showBrowser(terminalId);
    return () => hideBrowser(terminalId);
  }, [terminalId]);

  // Pages lay out for the panel's size.
  useEffect(() => {
    const el = viewport.current;
    if (!el || view?.status !== 'open') return;
    let timer = 0;
    const send = () => {
      const width = Math.round(el.clientWidth);
      const height = Math.round(el.clientHeight);
      if (width < 50 || height < 50 || (width === size.current.width && height === size.current.height))
        return;
      size.current = { width, height };
      browserCommand(terminalId, { kind: 'resize', width, height, dpr: window.devicePixelRatio || 1 });
    };
    const ro = new ResizeObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(send, 120);
    });
    ro.observe(el);
    send();
    return () => {
      ro.disconnect();
      window.clearTimeout(timer);
    };
  }, [terminalId, view?.status]);

  /**
   * A point on the panel, in the page's CSS pixels. The image is drawn from the top-left corner one image pixel per
   * screen pixel (shrunk only when larger than the panel), and the page may not be the panel's size (Claude's tools
   * can set their own): its w × h CSS pixels span the drawn image.
   */
  const point = (e: MouseEvent | WheelEvent) => {
    const r = viewport.current!.getBoundingClientRect();
    const img = frameImg.current;
    const f = view?.frame;
    if (!img || !f || !img.naturalWidth || !img.naturalHeight)
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    const box = img.getBoundingClientRect();
    // object-fit: contain inside the image's box: the drawn width.
    const drawn = Math.min(box.width, (box.height * img.naturalWidth) / img.naturalHeight);
    const k = drawn > 0 ? f.w / drawn : 1;
    return { x: (e.clientX - box.left) * k, y: (e.clientY - box.top) * k };
  };
  const mouse = (e: MouseEvent, type: 'mousePressed' | 'mouseReleased' | 'mouseMoved') => {
    if (type === 'mousePressed') viewport.current?.focus();
    const { x, y } = point(e);
    browserInput(terminalId, {
      kind: 'mouse',
      type,
      x,
      y,
      button: type === 'mouseMoved' ? 'none' : (BUTTONS[e.button] ?? 'left'),
      buttons: e.buttons,
      clickCount: type === 'mouseMoved' ? 0 : e.detail || 1,
      modifiers: modifiers(e),
    });
  };
  const key = (e: KeyboardEvent, down: boolean) => {
    // The page gets every key (Tab moves its focus, not Atelier's).
    e.preventDefault();
    e.stopPropagation();
    const text = down && e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : undefined;
    browserInput(terminalId, {
      kind: 'key',
      type: down ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp',
      key: e.key,
      code: e.code,
      keyCode: e.keyCode,
      modifiers: modifiers(e),
      ...(text ? { text } : {}),
    });
  };

  const active = view?.tabs.find((x) => x.id === view.active);
  const tabTitle = (title: string, url: string) =>
    title || (url === 'about:blank' ? t('browser.blank') : url);

  let body;
  if (!view || view.status === 'starting') body = <div className={s.message}>{t('browser.starting')}</div>;
  else if (view.status === 'no-browser')
    body = <div className={s.message}>{t('browser.noBrowser', where)}</div>;
  else if (view.status === 'failed' || view.status === 'closed')
    body = (
      <div className={s.message}>
        <span>{view.status === 'closed' ? t('browser.closed') : t('browser.failed', view.detail ?? '')}</span>
        <Button onClick={() => void showBrowser(terminalId)}>{t('browser.reopen')}</Button>
      </div>
    );
  else
    body = view.frame ? (
      <img
        ref={frameImg}
        className={s.frame}
        src={view.frame.url}
        alt={active?.title ?? ''}
        draggable={false}
        onLoad={(e) => {
          // One image pixel per screen pixel: sharp, never enlarged (the image comes in device pixels).
          const img = e.currentTarget;
          const dpr = window.devicePixelRatio || 1;
          img.style.width = `${img.naturalWidth / dpr}px`;
          img.style.height = `${img.naturalHeight / dpr}px`;
          frameDrawn(terminalId);
        }}
      />
    ) : null;

  return (
    <div className={s.panel} aria-label={t('browser.toggle')}>
      <div className={s.tabs} role="tablist">
        {view?.tabs.map((tab) => (
          <div
            key={tab.id}
            role="tab"
            aria-selected={tab.id === view.active}
            title={tab.url}
            className={cx(s.tab, tab.id === view.active && s.tabOn)}
            onPointerDown={(e) =>
              e.button === 0 && browserCommand(terminalId, { kind: 'activate', id: tab.id })
            }
            onAuxClick={(e) =>
              e.button === 1 && browserCommand(terminalId, { kind: 'close-tab', id: tab.id })
            }
          >
            <span className={s.tabTitle}>{tabTitle(tab.title, tab.url)}</span>
            <IconButton
              label={t('browser.closeTab')}
              size="sm"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => browserCommand(terminalId, { kind: 'close-tab', id: tab.id })}
            >
              <Dismiss12Regular />
            </IconButton>
          </div>
        ))}
        <IconButton
          label={t('browser.newTab')}
          size="sm"
          onClick={() => browserCommand(terminalId, { kind: 'new-tab' })}
        >
          <Add16Regular />
        </IconButton>
      </div>
      <div className={s.bar}>
        <IconButton
          label={t('browser.back')}
          size="sm"
          onClick={() => browserCommand(terminalId, { kind: 'back' })}
        >
          <ArrowLeft16Regular />
        </IconButton>
        <IconButton
          label={t('browser.forward')}
          size="sm"
          onClick={() => browserCommand(terminalId, { kind: 'forward' })}
        >
          <ArrowRight16Regular />
        </IconButton>
        <IconButton
          label={t('browser.reload')}
          size="sm"
          onClick={() => browserCommand(terminalId, { kind: 'reload' })}
        >
          <ArrowClockwise16Regular />
        </IconButton>
        <input
          className={s.address}
          aria-label={t('browser.address')}
          title={t('browser.hint', where)}
          placeholder={t('browser.address')}
          spellCheck={false}
          value={editing ?? (active?.url === 'about:blank' ? '' : (active?.url ?? ''))}
          onFocus={(e) => {
            setEditing(e.currentTarget.value);
            e.currentTarget.select();
          }}
          onChange={(e) => setEditing(e.target.value)}
          onBlur={() => setEditing(null)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') return e.currentTarget.blur();
            if (e.key !== 'Enter' || !editing?.trim()) return;
            browserCommand(terminalId, { kind: 'navigate', url: editing });
            e.currentTarget.blur();
            viewport.current?.focus();
          }}
        />
      </div>
      <div
        ref={viewport}
        className={s.viewport}
        tabIndex={0}
        onMouseDown={(e) => mouse(e, 'mousePressed')}
        onMouseUp={(e) => mouse(e, 'mouseReleased')}
        onMouseMove={(e) => (e.buttons !== 0 || view?.frame ? mouse(e, 'mouseMoved') : undefined)}
        onContextMenu={(e) => e.preventDefault()}
        onWheel={(e) => {
          const { x, y } = point(e);
          browserInput(terminalId, {
            kind: 'mouse',
            type: 'mouseWheel',
            x,
            y,
            button: 'none',
            buttons: 0,
            clickCount: 0,
            deltaX: e.deltaX,
            deltaY: e.deltaY,
            modifiers: modifiers(e),
          });
        }}
        onKeyDown={(e) => key(e, true)}
        onKeyUp={(e) => key(e, false)}
        onPaste={(e) => {
          const text = e.clipboardData.getData('text/plain');
          if (text) browserInput(terminalId, { kind: 'text', text });
          e.preventDefault();
        }}
      >
        {body}
      </div>
    </div>
  );
}

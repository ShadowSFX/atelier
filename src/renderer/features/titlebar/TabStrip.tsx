import { ChevronLeft16Regular, ChevronRight16Regular } from '@fluentui/react-icons';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from '../../components/Button';
import { useT } from '../../state/app';
import { nextTabScroll, revealTab, type Span, type View } from '@shared/tabScroll';
import s from './TitleBar.module.css';

/** Width of the fade on a side with more tabs (kept clear of the tab being shown). */
const FADE = 16;
/** Holding an arrow: first repeat after HOLD_DELAY, then one tab every HOLD_REPEAT. */
const HOLD_DELAY = 350;
const HOLD_REPEAT = 150;
/** Dragging a tab or a card over an arrow: one tab every DRAG_STEP. */
const DRAG_STEP = 250;

interface Edges {
  overflow: boolean;
  left: boolean;
  right: boolean;
}

const viewOf = (el: HTMLElement, target: number | null): View => ({
  scrollLeft: target ?? el.scrollLeft,
  width: el.clientWidth,
  scrollWidth: el.scrollWidth,
});

/** Each tab's span in the strip's content coordinates (the strip is their offset parent). */
const spanOf = (x: HTMLElement): Span => ({ left: x.offsetLeft, right: x.offsetLeft + x.offsetWidth });

const smooth = (): ScrollBehavior =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';

/**
 * The project tabs as a horizontal strip: it scrolls when they don't fit, with arrows on both sides only then
 * (click: one tab; hold: keep going; the wheel scrolls it too). The active tab is always brought into view.
 * Scrolled by hand, never with scrollIntoView: that would scroll the window's own (clipped) containers as well.
 */
export function TabStrip({
  activeId,
  count,
  dragTypes,
  children,
}: {
  /** The tab to keep in view (null: none, e.g. the library is open). */
  activeId: string | null;
  count: number;
  /** Drag data types that scroll the strip while held over an arrow. */
  dragTypes: readonly string[];
  children: ReactNode;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<Edges>({ overflow: false, left: false, right: false });
  /** Where a smooth scroll is heading (steps chain from there, not from mid-animation). */
  const target = useRef<number | null>(null);
  const hold = useRef(0);
  const lastDragStep = useRef(0);

  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    const next = { overflow: max > 1, left: el.scrollLeft > 1, right: el.scrollLeft < max - 1 };
    setEdges((p) =>
      p.overflow === next.overflow && p.left === next.left && p.right === next.right ? p : next,
    );
  }, []);

  /** One tab in that direction; false when the strip is already at that end. */
  const step = useCallback((dir: 1 | -1): boolean => {
    const el = ref.current;
    if (!el) return false;
    const v = viewOf(el, target.current);
    const tabs = [...el.querySelectorAll<HTMLElement>('[role="tab"]')].map(spanOf);
    const left = nextTabScroll(tabs, v, dir, FADE);
    if (Math.abs(left - v.scrollLeft) < 1) return false;
    target.current = left;
    el.scrollTo({ left, behavior: smooth() });
    return true;
  }, []);

  const stopHold = useCallback(() => {
    window.clearTimeout(hold.current);
    hold.current = 0;
  }, []);

  const startHold = (dir: 1 | -1) => {
    stopHold();
    if (!step(dir)) return;
    const repeat = (delay: number) => {
      hold.current = window.setTimeout(() => {
        if (step(dir)) repeat(HOLD_REPEAT);
        else hold.current = 0;
      }, delay);
    };
    repeat(HOLD_DELAY);
    // The arrow may turn disabled (or the pointer leave it) before the button is released.
    window.addEventListener('pointerup', stopHold, { once: true });
    window.addEventListener('pointercancel', stopHold, { once: true });
  };

  /** Scrolls just enough to show the active tab (none while the library is open). */
  const reveal = useCallback(() => {
    const el = ref.current;
    const tab = el?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!el || !tab) return;
    const left = revealTab(spanOf(tab), viewOf(el, null), FADE);
    if (Math.abs(left - el.scrollLeft) < 1) return;
    target.current = null;
    el.scrollLeft = left;
  }, []);

  // Overflow and ends follow the strip's width, each tab's width (names, count) and the scroll position. A strip
  // that changes width (the window, the arrows coming or going) brings the active tab back into view.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth;
        reveal();
      }
      measure();
    });
    ro.observe(el);
    for (const tab of el.children) ro.observe(tab);
    const onScrollEnd = () => {
      target.current = null;
      measure();
    };
    el.addEventListener('scroll', measure, { passive: true });
    el.addEventListener('scrollend', onScrollEnd);
    measure();
    return () => {
      ro.disconnect();
      el.removeEventListener('scroll', measure);
      el.removeEventListener('scrollend', onScrollEnd);
    };
  }, [count, measure, reveal]);

  // The active tab comes into view when it changes and when tabs come or go.
  useLayoutEffect(reveal, [activeId, count, reveal]);

  useEffect(() => stopHold, [stopHold]);

  /** A drag held over an arrow scrolls one tab every DRAG_STEP. */
  const dragStep = (dir: 1 | -1, types: readonly string[]) => {
    if (!dragTypes.some((x) => types.includes(x))) return;
    const now = performance.now();
    if (now - lastDragStep.current < DRAG_STEP) return;
    lastDragStep.current = now;
    step(dir);
  };
  const arrow = (dir: 1 | -1) => (
    <Arrow
      dir={dir}
      label={t(dir < 0 ? 'projects.scrollLeft' : 'projects.scrollRight')}
      enabled={dir < 0 ? edges.left : edges.right}
      onHold={startHold}
      onRelease={stopHold}
      onStep={step}
      onDragStep={dragStep}
    />
  );

  return (
    <div className={s.strip}>
      {edges.overflow && arrow(-1)}
      <div
        ref={ref}
        className={s.tabs}
        role="tablist"
        aria-label="Projects"
        data-drop-end=""
        data-fade-left={edges.left || undefined}
        data-fade-right={edges.right || undefined}
        onWheel={(e) => {
          // A vertical wheel scrolls the strip sideways (a horizontal one, and Shift+wheel, already do).
          const el = ref.current;
          if (!el || e.shiftKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
          target.current = null;
          el.scrollLeft += e.deltaY;
        }}
      >
        {children}
      </div>
      {edges.overflow && arrow(1)}
    </div>
  );
}

function Arrow({
  dir,
  label,
  enabled,
  onHold,
  onRelease,
  onStep,
  onDragStep,
}: {
  dir: 1 | -1;
  label: string;
  enabled: boolean;
  onHold: (dir: 1 | -1) => void;
  onRelease: () => void;
  onStep: (dir: 1 | -1) => void;
  onDragStep: (dir: 1 | -1, types: readonly string[]) => void;
}) {
  return (
    <IconButton
      label={label}
      size="sm"
      className={s.arrow}
      tabIndex={-1}
      disabled={!enabled}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault(); // no focus ring, no text selection while held
        onHold(dir);
      }}
      onPointerLeave={onRelease}
      // Assistive technology "clicks" without a pointer.
      onClick={(e) => {
        if (e.detail === 0) onStep(dir);
      }}
      onDragOver={(e) => onDragStep(dir, e.dataTransfer.types)}
    >
      {dir < 0 ? <ChevronLeft16Regular /> : <ChevronRight16Regular />}
    </IconButton>
  );
}

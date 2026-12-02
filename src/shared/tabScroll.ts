/**
 * Scroll positions for the project tab strip (pure: no DOM, unit-tested). Positions are in the strip's content
 * coordinates; `edge` is the width of the fade on each side, kept clear of the tab being shown.
 */

export interface Span {
  left: number;
  right: number;
}

export interface View {
  scrollLeft: number;
  width: number;
  scrollWidth: number;
}

const clamp = (v: number, v0: View) => Math.max(0, Math.min(Math.max(0, v0.scrollWidth - v0.width), v));

/**
 * The scroll position one tab further: to the right, the first tab not fully shown ends at the right edge; to the
 * left, the last tab not fully shown starts at the left edge.
 */
export function nextTabScroll(tabs: readonly Span[], v: View, dir: 1 | -1, edge = 0): number {
  if (dir > 0) {
    const right = v.scrollLeft + v.width - edge;
    const next = tabs.find((t) => t.right > right + 1);
    return clamp(next ? next.right - v.width + edge : Infinity, v);
  }
  const left = v.scrollLeft + edge;
  const prev = [...tabs].reverse().find((t) => t.left < left - 1);
  return clamp(prev ? prev.left - edge : 0, v);
}

/** The nearest scroll position that shows the whole tab (the current one when it is shown already). */
export function revealTab(tab: Span, v: View, edge = 0): number {
  if (tab.left - edge < v.scrollLeft) return clamp(tab.left - edge, v);
  if (tab.right + edge > v.scrollLeft + v.width) return clamp(tab.right + edge - v.width, v);
  return v.scrollLeft;
}

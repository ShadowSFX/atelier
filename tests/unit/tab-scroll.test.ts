import { describe, expect, it } from 'vitest';
import { nextTabScroll, revealTab, type Span } from '@shared/tabScroll';

// Ten 100px tabs with a 2px gap, after 3px of padding: tab i spans [3 + 102i, 103 + 102i].
const tabs: Span[] = Array.from({ length: 10 }, (_, i) => ({ left: 3 + 102 * i, right: 103 + 102 * i }));
const scrollWidth = 3 + 102 * 10 - 2 + 3; // 1024
const view = (scrollLeft: number, width = 350) => ({ scrollLeft, width, scrollWidth });

describe('nextTabScroll', () => {
  it('to the right, ends the first partly hidden tab at the right edge', () => {
    // [0, 350] shows tabs 0-2 whole; tab 3 ([309, 409]) is cut.
    expect(nextTabScroll(tabs, view(0), 1)).toBe(409 - 350);
  });

  it('keeps the fade clear of the tab it shows', () => {
    expect(nextTabScroll(tabs, view(0), 1, 16)).toBe(409 - 350 + 16);
  });

  it('to the left, starts the last partly hidden tab at the left edge', () => {
    // [400, 750]: tab 3 ([309, 409]) is cut on the left.
    expect(nextTabScroll(tabs, view(400), -1)).toBe(309);
  });

  it('stops at both ends', () => {
    const max = scrollWidth - 350;
    expect(nextTabScroll(tabs, view(max), 1)).toBe(max);
    expect(nextTabScroll(tabs, view(0), -1)).toBe(0);
    expect(nextTabScroll(tabs, view(max - 1), 1)).toBe(max);
    expect(nextTabScroll(tabs, view(5), -1, 16)).toBe(0);
  });

  it('does nothing when everything fits or there are no tabs', () => {
    expect(nextTabScroll(tabs, view(0, 2000), 1)).toBe(0);
    expect(nextTabScroll(tabs, view(0, 2000), -1)).toBe(0);
    expect(nextTabScroll([], { scrollLeft: 0, width: 300, scrollWidth: 300 }, 1)).toBe(0);
  });

  it('moves a single tab wider than the view to its end', () => {
    const wide = [{ left: 3, right: 503 }];
    expect(nextTabScroll(wide, { scrollLeft: 0, width: 300, scrollWidth: 506 }, 1)).toBe(503 - 300);
  });
});

describe('revealTab', () => {
  it('leaves a tab already shown where it is', () => {
    expect(revealTab(tabs[1]!, view(0))).toBe(0);
  });

  it('scrolls just enough to show a tab on the right or on the left', () => {
    expect(revealTab(tabs[9]!, view(0))).toBe(1021 - 350);
    expect(revealTab(tabs[2]!, view(500), 16)).toBe(207 - 16);
  });

  it('never goes past the ends', () => {
    expect(revealTab(tabs[0]!, view(300), 16)).toBe(0);
    expect(revealTab(tabs[9]!, view(0), 16)).toBe(scrollWidth - 350);
  });
});

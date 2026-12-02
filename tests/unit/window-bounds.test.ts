import { describe, expect, it } from 'vitest';
import { restoreBounds, type Rect } from '../../src/main/windowBounds';

// The owner's setup: a 2560 ultrawide (primary) and a 1920 monitor on its right, both with a 48px taskbar.
const wide: Rect = { x: 0, y: 0, width: 2560, height: 1032 };
const small: Rect = { x: 2560, y: 0, width: 1920, height: 1032 };
const areas = [small, wide];

describe('restoreBounds', () => {
  it('keeps bounds that fit their display', () => {
    const b = { x: 2930, y: 86, width: 1320, height: 820, maximized: true };
    expect(restoreBounds(b, areas, wide)).toEqual(b);
  });

  it('shrinks a window saved wider than the display it opens on, and moves it back inside', () => {
    const b = { x: 2600, y: 60, width: 2400, height: 900, maximized: false };
    expect(restoreBounds(b, areas, wide)).toEqual({
      x: 2560,
      y: 60,
      width: 1920,
      height: 900,
      maximized: false,
    });
  });

  it('shrinks a window taller than the work area', () => {
    const b = { x: 100, y: 0, width: 1200, height: 1400, maximized: false };
    expect(restoreBounds(b, areas, wide)).toEqual({
      x: 100,
      y: 0,
      width: 1200,
      height: 1032,
      maximized: false,
    });
  });

  it('leaves a window the user put partly off-screen where it was when its size fits', () => {
    const b = { x: 2000, y: 100, width: 1000, height: 700, maximized: false };
    expect(restoreBounds(b, areas, wide)).toEqual(b);
  });

  it('drops a position that is on no display and fits the size to the primary display', () => {
    const b = { x: 9000, y: 50, width: 3000, height: 900, maximized: false };
    expect(restoreBounds(b, areas, wide)).toEqual({ width: 2560, height: 900, maximized: false });
  });

  it('fits a window with no saved position to the primary display', () => {
    expect(restoreBounds({ width: 1320, height: 820, maximized: false }, areas, wide)).toEqual({
      width: 1320,
      height: 820,
      maximized: false,
    });
  });

  it('never goes below the window minimums on a tiny work area', () => {
    const tiny: Rect = { x: 0, y: 0, width: 640, height: 400 };
    expect(restoreBounds({ x: 0, y: 0, width: 1320, height: 820, maximized: false }, [tiny], tiny)).toEqual({
      x: 0,
      y: 0,
      width: 760,
      height: 460,
      maximized: false,
    });
  });
});

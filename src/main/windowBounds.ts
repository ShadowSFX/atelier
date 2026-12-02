/** Saved window bounds against the connected displays (pure: no Electron, unit-tested). */

export interface SavedBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const MIN_WIDTH = 760;
export const MIN_HEIGHT = 460;

/** Whether the saved position puts the window's top-left area on this work area (a usable title bar). */
function lands(b: SavedBounds, a: Rect): boolean {
  return b.x! + 100 > a.x && b.x! < a.x + a.width - 100 && b.y! >= a.y - 10 && b.y! < a.y + a.height - 60;
}

/**
 * Bounds to restore the window with: the saved position only if it is still on a connected display, and a size
 * that fits the work area of the display it opens on (a window saved on a wide monitor would otherwise hang past
 * the edge of a narrower one). The minimums of the window win over a tiny work area.
 */
export function restoreBounds(b: SavedBounds, workAreas: readonly Rect[], primary: Rect): SavedBounds {
  const on = b.x !== undefined && b.y !== undefined ? workAreas.find((a) => lands(b, a)) : undefined;
  const area = on ?? primary;
  const width = Math.max(MIN_WIDTH, Math.min(b.width, area.width));
  const height = Math.max(MIN_HEIGHT, Math.min(b.height, area.height));
  if (!on) return { width, height, maximized: b.maximized };
  // A window that had to shrink is moved back inside; one the user left partly off-screen stays where it was.
  const x = width < b.width ? Math.max(area.x, Math.min(b.x!, area.x + area.width - width)) : b.x!;
  const y = height < b.height ? Math.max(area.y, Math.min(b.y!, area.y + area.height - height)) : b.y!;
  return { x, y, width, height, maximized: b.maximized };
}

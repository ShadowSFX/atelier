import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
/** The renderer's inspection hook (src/renderer/terminal/registry.ts), as seen from page.evaluate. */
declare const window: {
  __atelier?: {
    ids(): string[];
    text(id: string, lines?: number): string | null;
    atBottom(id: string): boolean | null;
  };
  innerWidth: number;
};

/**
 * The window's layout: it never grows wider than the window (many project tabs used to crop the whole app on a
 * narrower monitor), the tab strip scrolls with arrows, the title bar keeps a drag gap, and a terminal scrolled
 * back shows a button to its last line. Drives the built app (npm run build) with a throwaway profile.
 */
const root = resolve(__dirname, '../..');
const base = mkdtempSync(join(tmpdir(), 'atelier-e2e-layout-'));
const userData = join(base, 'profile');
const PROJECTS = 12;

test.afterAll(() => {
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* a crashed app may still hold files */
  }
});

async function launch(): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [root],
    cwd: root,
    env: { ...process.env, ATELIER_USER_DATA: userData },
  });
  const page = await app.firstWindow();
  await page.waitForSelector('header');
  return { app, page };
}

async function openProject(app: ElectronApplication, dir: string): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, d) => BrowserWindow.getAllWindows()[0]!.webContents.send('app:open-project', d),
    dir,
  );
}

async function setWidth(app: ElectronApplication, page: Page, width: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, w) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    if (win.isMaximized()) win.unmaximize();
    win.setBounds({ x: 40, y: 20, width: w, height: 800 });
  }, width);
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
}

const widthOf = (page: Page, selector: string) =>
  page.locator(selector).evaluate((el) => Math.round(el.getBoundingClientRect().width));

const strip = (page: Page) => page.getByRole('tablist');
const scrollLeft = (page: Page) => strip(page).evaluate((el) => el.scrollLeft);

/** Whether the tab is fully inside the strip's visible part. */
const tabShown = (page: Page, name: string) =>
  page.getByRole('tab', { name }).evaluate((tab) => {
    const s = tab.parentElement!.getBoundingClientRect();
    const r = tab.getBoundingClientRect();
    return r.left >= s.left - 1 && r.right <= s.right + 1;
  });

test('layout fits the window, tabs scroll, terminals scroll to bottom', async () => {
  const { app, page } = await launch();
  for (let i = 0; i < PROJECTS; i++) {
    const dir = join(base, `project ${String(i).padStart(2, '0')}`);
    mkdirSync(dir);
    await openProject(app, dir);
  }
  await expect(page.getByRole('tab')).toHaveCount(PROJECTS);

  // Many tabs never make the app wider than the window (the title bar, the body and the status bar all fit).
  for (const width of [1920, 1200, 800]) {
    await setWidth(app, page, width);
    expect(await widthOf(page, 'header')).toBe(width);
    expect(await widthOf(page, 'footer')).toBe(width);
    expect(await page.locator('#root > div').evaluate((el) => el.scrollWidth)).toBe(width);
  }

  // At 800px the tabs overflow: arrows, the left one disabled at the start; the drag gap stays; search is an icon.
  await setWidth(app, page, 800);
  const left = page.getByRole('button', { name: /Scroll tabs left|Desplazar pestañas a la izquierda/ });
  const right = page.getByRole('button', { name: /Scroll tabs right|Desplazar pestañas a la derecha/ });
  // The last project opened is the active one, kept in view: the strip starts scrolled to the end.
  await expect.poll(() => tabShown(page, `project ${PROJECTS - 1}`)).toBe(true);
  await expect(right).toBeDisabled();
  await expect(left).toBeEnabled();
  expect(await widthOf(page, 'header [data-drop-end]:not([role="tablist"])')).toBeGreaterThanOrEqual(48);
  const search = page.getByRole('button', { name: /Search projects|Buscar proyectos/ });
  expect(await search.evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBeLessThanOrEqual(32);

  // Left arrow: one tab at a time; at the start the left arrow turns disabled.
  const before = await scrollLeft(page);
  await left.click();
  await expect.poll(() => scrollLeft(page)).toBeLessThan(before);
  await expect(right).toBeEnabled();
  await left.click({ delay: 3000 }); // held: keeps going to the start
  await expect.poll(() => scrollLeft(page)).toBe(0);
  await expect(left).toBeDisabled();
  await expect.poll(() => tabShown(page, 'project 00')).toBe(true);

  // The wheel scrolls the strip sideways.
  await strip(page).hover();
  await page.mouse.wheel(0, 300);
  await expect.poll(() => scrollLeft(page)).toBeGreaterThan(0);

  // Activating a hidden project (Ctrl+PageUp: the previous one) brings its tab into view.
  await page.locator('main').click({ position: { x: 200, y: 200 } });
  await page.keyboard.press('Control+PageUp');
  await expect.poll(() => tabShown(page, 'project 10')).toBe(true);

  // Wide enough: no arrows, the full search box.
  await setWidth(app, page, 2400);
  await expect(left).toHaveCount(0);
  await expect(right).toHaveCount(0);
  expect(await search.evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBeGreaterThan(140);

  // A terminal scrolled back shows the button to its last line; output while scrolled back keeps it shown.
  await setWidth(app, page, 1400);
  const ids = await page.evaluate(() => window.__atelier!.ids());
  const id = (
    await Promise.all(
      ids.map(async (i) => ({ i, shown: await page.locator(`main [data-terminal="${i}"]`).count() })),
    )
  ).find((x) => x.shown)!.i;
  const pane = page.locator('main section').first();
  await pane.click({ position: { x: 200, y: 200 } });
  // 300 rows now, more a few seconds later (typing scrolls to the bottom, so it is typed before scrolling back).
  await page.keyboard.type('1..300 | % { "row $_" }; Start-Sleep -Seconds 4; 1..3 | % { "late $_" }', {
    delay: 2,
  });
  await page.keyboard.press('Enter');
  await expect
    .poll(() => page.evaluate((i) => window.__atelier!.text(i) ?? '', id), { timeout: 30_000 })
    .toMatch(/row 300/);
  const toBottom = page.getByRole('button', { name: /Scroll to bottom|Ir al final/ });
  await expect(toBottom).toHaveCount(0);
  await pane.hover({ position: { x: 200, y: 200 } });
  await page.mouse.wheel(0, -1500);
  await expect(toBottom).toBeVisible();
  expect(await page.evaluate((i) => window.__atelier!.atBottom(i), id)).toBe(false);
  await expect
    .poll(() => page.evaluate((i) => window.__atelier!.text(i) ?? '', id), { timeout: 15_000 })
    .toMatch(/^late 3$/m);
  await expect(toBottom).toBeVisible();
  expect(await page.evaluate((i) => window.__atelier!.atBottom(i), id)).toBe(false);
  await toBottom.click();
  await expect(toBottom).toHaveCount(0);
  expect(await page.evaluate((i) => window.__atelier!.atBottom(i), id)).toBe(true);
  // The keyboard is back in the terminal.
  expect(await page.evaluate(() => !!document.activeElement?.closest('.xterm'))).toBe(true);

  // Ctrl+Shift+End does the same.
  await page.mouse.wheel(0, -1500);
  await expect(toBottom).toBeVisible();
  await page.keyboard.press('Control+Shift+End');
  await expect(toBottom).toHaveCount(0);

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy());
  await app.close().catch(() => {});
});

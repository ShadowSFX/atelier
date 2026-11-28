import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electronPath from 'electron';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

/** The renderer's inspection hook (src/renderer/terminal/registry.ts), as seen from page.evaluate. */
declare const window: { __atelier?: { ids(): string[]; text(id: string, lines?: number): string | null } };

const root = resolve(__dirname, '../..');
const base = mkdtempSync(join(tmpdir(), 'atelier-bg-'));
const userData = join(base, 'profile');
const proj = join(base, 'bg-proj');
mkdirSync(proj);
mkdirSync(userData);
writeFileSync(join(userData, 'settings.json'), JSON.stringify({ keepRunningInBackground: true }));
const env = { ...process.env, ATELIER_USER_DATA: userData };

test.afterAll(() => {
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* a crashed app may still hold files */
  }
});

const ids = (page: Page) => page.evaluate(() => window.__atelier!.ids());
const text = (page: Page, id: string) => page.evaluate((i) => window.__atelier!.text(i) ?? '', id);
const waitText = (page: Page, id: string, re: RegExp) =>
  expect.poll(() => text(page, id), { timeout: 30_000, message: `terminal text matching ${re}` }).toMatch(re);
const visible = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? null);

test('closing the window keeps Atelier and its shells running; starting it again shows the window', async () => {
  const app = await electron.launch({ args: [root], cwd: root, env });
  const page = await app.firstWindow();
  await page.waitForSelector('header');
  await app.evaluate(
    ({ BrowserWindow }, d) => BrowserWindow.getAllWindows()[0]!.webContents.send('app:open-project', d),
    proj,
  );
  await expect.poll(async () => (await ids(page)).length).toBeGreaterThanOrEqual(1);
  const [id] = await ids(page);
  await waitText(page, id!, /bg-proj/);
  await page.locator('main section').first().click();
  await page.keyboard.type('$n = 7', { delay: 2 });
  await page.keyboard.press('Enter');

  // Closing: the window goes, Atelier stays (no question about running programs, nothing quits).
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await expect.poll(() => visible(app)).toBe(false);

  // Starting Atelier again (another process) reaches the running one: it shows its window and exits.
  const second = spawn(electronPath as unknown as string, [root], { env, stdio: 'ignore' });
  const code = await new Promise<number | null>((r) => second.on('exit', r));
  expect(code).toBe(0);
  await expect.poll(() => visible(app)).toBe(true);

  // The same shell kept running meanwhile.
  await page.locator('main section').first().click();
  await page.keyboard.type('"STILL-$($n * 6)"', { delay: 2 });
  await page.keyboard.press('Enter');
  await waitText(page, id!, /STILL-42/);

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy());
  await app.close().catch(() => undefined);
});

test('started with --background, Atelier runs without showing its window', async () => {
  const app = await electron.launch({ args: [root, '--background'], cwd: root, env });
  const page = await app.firstWindow();
  await page.waitForSelector('header');
  // The page loads (it attaches the terminals) but the window stays hidden until the tray opens it.
  await expect.poll(async () => (await ids(page)).length).toBeGreaterThanOrEqual(1);
  expect(await visible(app)).toBe(false);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy());
  await app.close().catch(() => undefined);
});

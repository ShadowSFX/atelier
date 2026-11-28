import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test, type Page } from '@playwright/test';

/** The renderer's inspection hook (src/renderer/terminal/registry.ts), as seen from page.evaluate. */
declare const window: { __atelier?: { ids(): string[]; text(id: string, lines?: number): string | null } };

const root = resolve(__dirname, '../..');
const base = mkdtempSync(join(tmpdir(), 'atelier-reattach-'));
const userData = join(base, 'profile');
const proj = join(base, 'reattach-proj');
mkdirSync(proj);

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

test('reloading the window keeps the shells: it attaches to them again', async () => {
  const app = await electron.launch({
    args: [root],
    cwd: root,
    env: { ...process.env, ATELIER_USER_DATA: userData },
  });
  let page = await app.firstWindow();
  await page.waitForSelector('header');
  await app.evaluate(
    ({ BrowserWindow }, d) => BrowserWindow.getAllWindows()[0]!.webContents.send('app:open-project', d),
    proj,
  );
  await expect.poll(async () => (await ids(page)).length).toBeGreaterThanOrEqual(1);
  const [id] = await ids(page);
  await waitText(page, id!, /reattach-proj/);
  await page.locator('main section').first().click();
  await page.keyboard.type('$x = 41; "MARK-$($x + 1) PID-$PID"', { delay: 2 });
  await page.keyboard.press('Enter');
  await waitText(page, id!, /MARK-42 PID-\d+/);
  const pid = /MARK-42 PID-(\d+)/.exec(await text(page, id!))![1];

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.reload());
  page = await app.firstWindow();
  await page.waitForSelector('header');
  await expect.poll(async () => (await ids(page)).includes(id!)).toBe(true);
  // The screen comes back from the host, and the same shell (same pid, same variable) answers.
  await waitText(page, id!, /MARK-42 PID-/);
  await page.locator('main section').first().click();
  await page.keyboard.type('"AGAIN-$($x + 1) PID-$PID"', { delay: 2 });
  await page.keyboard.press('Enter');
  await waitText(page, id!, new RegExp(`AGAIN-42 PID-${pid}`));
  // What is typed lands on the prompt's line (the view and ConPTY agree on the cursor).
  await page.keyboard.type('ZZTYPED', { delay: 2 });
  await waitText(page, id!, /ZZTYPED/);
  const line = (await text(page, id!))
    .split('\n')
    .reverse()
    .find((l) => l.includes('ZZTYPED'));
  expect(line).toMatch(/reattach-proj/);

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy());
  await app.close().catch(() => undefined);
});

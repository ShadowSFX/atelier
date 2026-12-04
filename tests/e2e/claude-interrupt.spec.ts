import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

/** The renderer's inspection hook (src/renderer/terminal/registry.ts), as seen from page.evaluate. */
declare const window: { __atelier?: { ids(): string[]; text(id: string, lines?: number): string | null } };

/**
 * A turn interrupted with Esc never sends Claude Code's Stop hook: the sidebar's status (and its animated glyph) must
 * still come back to idle, whether Claude was working, asking for a permission or asking a question. Real Claude
 * Code sessions and the API, so it only runs with ATELIER_E2E_CLAUDE=1.
 */
test.skip(
  !process.env.ATELIER_E2E_CLAUDE,
  'set ATELIER_E2E_CLAUDE=1 to run against a real Claude Code session',
);

const root = resolve(__dirname, '../..');
const base = mkdtempSync(join(tmpdir(), 'atelier-interrupt-'));
const project = join(base, 'interrupt-proj');
mkdirSync(project);
test.afterAll(() => {
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* files still held */
  }
});

const ids = (page: Page) => page.evaluate(() => window.__atelier!.ids());
const text = (page: Page, id: string) => page.evaluate((i) => window.__atelier!.text(i) ?? '', id);

let app: ElectronApplication;
let page: Page;
let id: string;
const state = () =>
  page
    .locator(`[data-claude-terminal="${id}"]`)
    .getAttribute('data-claude-state', { timeout: 1000 })
    .catch(() => null);

test.beforeAll(async () => {
  app = await electron.launch({
    args: [root],
    cwd: root,
    env: { ...process.env, ATELIER_USER_DATA: join(base, 'profile') },
  });
  page = await app.firstWindow();
  await page.waitForSelector('header');
  await app.evaluate(
    ({ BrowserWindow }, d) => BrowserWindow.getAllWindows()[0]!.webContents.send('app:open-project', d),
    project,
  );
  await expect.poll(async () => (await ids(page)).length).toBeGreaterThan(0);
  id = (await ids(page))[0]!;
  await expect.poll(() => text(page, id), { timeout: 30_000 }).toContain('interrupt-proj');
  await page.locator('main section').first().click();
  // Permissions asked as by default, whatever mode the account's settings choose (a permission prompt is tested).
  await page.keyboard.type('claude --permission-mode default', { delay: 5 });
  await page.keyboard.press('Enter');
  let trusted = false;
  await expect
    .poll(
      async () => {
        if (!trusted && /Yes, I trust this folder/.test(await text(page, id))) {
          trusted = true;
          await page.keyboard.press('ArrowDown'); // the default choice is "No, exit"
          await page.keyboard.press('Enter');
        }
        return state();
      },
      { timeout: 90_000, intervals: [1000] },
    )
    .toBe('idle');
});

test.afterAll(async () => {
  // Claude still runs: Atelier would ask before closing it. Close the window directly.
  await app
    ?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy())
    .catch(() => undefined);
  await app?.close().catch(() => undefined);
});

async function prompt(line: string, until: string): Promise<void> {
  await page.keyboard.type(line, { delay: 1 });
  await page.keyboard.press('Enter');
  await expect.poll(state, { timeout: 60_000, intervals: [250] }).toBe(until);
}

/** Esc, then the status must leave busy/waiting well before Claude's 60 s idle notification. */
async function escToIdle(): Promise<void> {
  await page.keyboard.press('Escape');
  try {
    await expect.poll(state, { timeout: 10_000, intervals: [250] }).toBe('idle');
    // And it stays there: no late hook of the interrupted turn brings back the spinner.
    await page.waitForTimeout(3000);
    expect(await state()).toBe('idle');
  } catch (err) {
    console.error('SCREEN>>', (await text(page, id)).slice(-2500));
    throw err;
  }
}

test('Esc while Claude works', async () => {
  test.setTimeout(120_000);
  await prompt(
    'Write a 1500-word essay about the history of lighthouses, directly as your answer, no tools.',
    'busy',
  );
  await page.waitForTimeout(1500);
  await escToIdle();
});

test('Esc on a permission prompt', async () => {
  test.setTimeout(120_000);
  await prompt('Use the Bash tool to run exactly this command: echo interrupt-probe > probe.txt', 'waiting');
  await escToIdle();
});

test('Esc on a question', async () => {
  test.setTimeout(120_000);
  await prompt(
    'Use the AskUserQuestion tool to ask me which color I like, with the options Red and Blue.',
    'waiting',
  );
  await escToIdle();
});

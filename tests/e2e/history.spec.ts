import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

/** The renderer's hooks, as seen from page.evaluate. */
declare const window: {
  __atelier?: { ids(): string[]; text(id: string, lines?: number): string | null };
  atelier: { invoke(channel: string, ...args: unknown[]): Promise<unknown> };
};

/**
 * Each project keeps its own command history (src/host/shell/history.ts): what is typed in one project's terminal comes
 * back with Up there, never in another project, and never lands in the computer's PowerShell history. Windows
 * PowerShell is the default shell here.
 */
const root = resolve(__dirname, '../..');
const base = mkdtempSync(join(tmpdir(), 'atelier-e2e-hist-'));
const userData = join(base, 'profile');
const projA = join(base, 'alpha project');
const projB = join(base, 'beta');
mkdirSync(projA);
mkdirSync(projB);
const globalHistory = join(
  process.env.APPDATA ?? '',
  'Microsoft',
  'Windows',
  'PowerShell',
  'PSReadLine',
  'ConsoleHost_history.txt',
);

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

const invoke = (page: Page, channel: string, ...args: unknown[]) =>
  page.evaluate(([c, a]) => window.atelier.invoke(c as string, ...(a as unknown[])), [
    channel,
    args,
  ] as const);
const ids = (page: Page) => page.evaluate(() => window.__atelier!.ids());
const text = (page: Page, id: string) => page.evaluate((i) => window.__atelier!.text(i) ?? '', id);
const switchTo = (page: Page, name: string) =>
  page.getByRole('tab', { name }).dispatchEvent('pointerdown', { button: 0 });
const lastLine = async (page: Page, id: string) =>
  (await text(page, id))
    .split('\n')
    .filter((l) => l.trim())
    .pop() ?? '';

/** The terminal whose prompt shows the folder's name. */
async function terminalOf(page: Page, folder: string): Promise<string> {
  let found = '';
  await expect
    .poll(
      async () => {
        for (const id of await ids(page)) if ((await text(page, id)).includes(folder)) found = id;
        return found;
      },
      { timeout: 30_000 },
    )
    .not.toBe('');
  return found;
}

test.skip(process.platform !== 'win32', 'PowerShell history');

test('each project remembers its own commands', async () => {
  test.setTimeout(120_000);
  const marker = 'hist-a-' + Math.random().toString(36).slice(2, 10);
  const { app, page } = await launch();

  await openProject(app, projA);
  await openProject(app, projB);
  await expect(page.getByRole('tab')).toHaveCount(2);
  const lib = (await invoke(page, 'library:load')) as { entries: { id: string; path: string }[] };
  const idOf = (dir: string) => lib.entries.find((e) => e.path.toLowerCase() === dir.toLowerCase())!.id;
  const fileA = join(userData, 'history', idOf(projA), 'powershell.txt');
  const fileB = join(userData, 'history', idOf(projB), 'powershell.txt');

  await switchTo(page, 'alpha project');
  const a = await terminalOf(page, 'alpha project');
  await page.locator('main section').first().click();
  await page.keyboard.type(`echo ${marker}`, { delay: 2 });
  await page.keyboard.press('Enter');
  await expect.poll(() => text(page, a)).toMatch(new RegExp(`^${marker}$`, 'm'));

  // In the project's file, not in the computer's history.
  await expect.poll(() => (existsSync(fileA) ? readFileSync(fileA, 'utf8') : '')).toContain(marker);
  if (existsSync(globalHistory)) expect(readFileSync(globalHistory, 'utf8')).not.toContain(marker);

  // A new shell of the same project gets it back with Up.
  await page.keyboard.type('exit', { delay: 2 });
  await page.keyboard.press('Enter');
  await expect.poll(() => text(page, a)).toMatch(/terminó con código|exited with code/);
  await page.keyboard.press('Enter');
  await expect.poll(() => lastLine(page, a), { timeout: 30_000 }).toMatch(/alpha project.*\$\W*$/);
  await page.keyboard.press('ArrowUp'); // `exit`, the last command
  await expect.poll(() => lastLine(page, a)).toMatch(/\$\W*exit$/);
  await page.keyboard.press('ArrowUp');
  await expect.poll(() => lastLine(page, a)).toContain(`echo ${marker}`);
  await page.keyboard.press('Escape');

  // Another project's shell never shows it.
  await switchTo(page, 'beta');
  const b = await terminalOf(page, 'beta');
  await page.locator('main section').first().click();
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(1500);
  expect(await text(page, b)).not.toContain(marker);
  await page.keyboard.press('Escape');

  // The first time, a project's history starts as a copy of the computer's.
  expect(existsSync(fileB)).toBe(true);
  if (existsSync(globalHistory)) {
    const head = readFileSync(globalHistory).subarray(0, 4096);
    expect(readFileSync(fileB).subarray(0, head.length).equals(head)).toBe(true);
  }
  expect(readFileSync(fileB, 'utf8')).not.toContain(marker);

  // Removed from the library: its history goes too; the other project's stays.
  await invoke(page, 'library:update', { op: 'remove', ids: [idOf(projB)] });
  await expect.poll(() => existsSync(join(userData, 'history', idOf(projB)))).toBe(false);
  expect(readdirSync(join(userData, 'history'))).toContain(idOf(projA));

  await app.close();
});

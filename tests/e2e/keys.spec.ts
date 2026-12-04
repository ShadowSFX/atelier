import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { ClaudeStatus } from '../../src/shared/ipc';

/** The renderer's inspection hook (src/renderer/terminal/registry.ts), as seen from page.evaluate. */
declare const window: { __atelier?: { ids(): string[]; text(id: string, lines?: number): string | null } };

/**
 * Shift+Enter (src/shared/terminalKeys.ts): xterm types \r for it like for Enter, so in a Claude Code session Atelier
 * types ESC+CR instead (Claude's new line); elsewhere, and while Claude asks, it stays \r.
 */
const root = resolve(__dirname, '../..');
const base = mkdtempSync(join(tmpdir(), 'atelier-keys-'));
const project = join(base, 'keys-proj');
mkdirSync(project);
// Prints every chunk it reads from a raw stdin as [hex]; Ctrl+C ends it.
writeFileSync(
  join(project, 'keys.cjs'),
  'process.stdin.setRawMode(true);\n' +
    "process.stdin.on('data', (d) => {\n" +
    "  const h = d.toString('hex');\n" +
    "  process.stdout.write('[' + h + ']\\r\\n');\n" +
    "  if (h === '03') process.exit(0);\n" +
    '});\n' +
    "process.stdout.write('KEYS-READY\\r\\n');\n",
);
test.afterAll(() => {
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* a crashed app may still hold files */
  }
});

const ids = (page: Page) => page.evaluate(() => window.__atelier!.ids());
const text = (page: Page, id: string) => page.evaluate((i) => window.__atelier!.text(i) ?? '', id);
function emit(app: ElectronApplication, channel: string, ...args: unknown[]): Promise<void> {
  return app.evaluate(
    ({ BrowserWindow }, { channel, args }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.send(channel, ...args),
    { channel, args },
  );
}

async function launch(name: string): Promise<{ app: ElectronApplication; page: Page; id: string }> {
  const app = await electron.launch({
    args: [root],
    cwd: root,
    env: { ...process.env, ATELIER_USER_DATA: join(base, name) },
  });
  const page = await app.firstWindow();
  await page.waitForSelector('header');
  await emit(app, 'app:open-project', project);
  await expect.poll(async () => (await ids(page)).length).toBeGreaterThan(0);
  const id = (await ids(page))[0]!;
  await expect.poll(() => text(page, id), { timeout: 30_000 }).toContain('keys-proj');
  await page.locator('main section').first().click();
  return { app, page, id };
}

test('Shift+Enter types ESC+CR only in a Claude session that takes input', async () => {
  test.setTimeout(90_000);
  const { app, page, id } = await launch('profile-bytes');
  await page.keyboard.type('node keys.cjs', { delay: 2 });
  await page.keyboard.press('Enter');
  await expect.poll(() => text(page, id), { timeout: 30_000 }).toContain('KEYS-READY');

  const shiftEnter = async (state: ClaudeStatus['state'], expected: string) => {
    await emit(app, 'claude:status', { terminalId: id, state, queued: 0 } satisfies ClaudeStatus);
    const before = (await text(page, id)).match(/\[[0-9a-f]+\]/g)?.length ?? 0;
    await page.keyboard.press('Shift+Enter');
    await expect
      .poll(async () => (await text(page, id)).match(/\[[0-9a-f]+\]/g)?.slice(before) ?? [])
      .toEqual([`[${expected}]`]);
  };
  await shiftEnter(null, '0d');
  await shiftEnter('idle', '1b0d');
  await shiftEnter('busy', '1b0d');
  await shiftEnter('done', '1b0d');
  await shiftEnter('waiting', '0d');
  await shiftEnter(null, '0d');

  // Enter itself never changes.
  await emit(app, 'claude:status', { terminalId: id, state: 'idle', queued: 0 } satisfies ClaudeStatus);
  await page.keyboard.press('Enter');
  await expect.poll(() => text(page, id)).toMatch(/\[1b0d\][\s\S]*\[0d\][\s\S]*\[0d\]\s*$/);

  await page.keyboard.press('Control+c');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy());
  await app.close().catch(() => undefined);
});

test('in a real Claude Code session, Shift+Enter starts a new line instead of sending', async () => {
  test.skip(
    !process.env.ATELIER_E2E_CLAUDE,
    'set ATELIER_E2E_CLAUDE=1 to run against a real Claude Code session',
  );
  test.setTimeout(180_000);
  const { app, page, id } = await launch('profile-claude');
  await page.keyboard.type('claude', { delay: 5 });
  await page.keyboard.press('Enter');
  const status = page.locator(`[data-claude-terminal="${id}"]`);
  let trusted = false;
  await expect
    .poll(
      async () => {
        if (!trusted && /Yes, I trust this folder/.test(await text(page, id))) {
          trusted = true;
          await page.keyboard.press('ArrowDown'); // the default choice is "No, exit"
          await page.keyboard.press('Enter');
        }
        return status.getAttribute('data-claude-state').catch(() => null);
      },
      { timeout: 90_000, intervals: [1000] },
    )
    .toBe('idle');

  await page.keyboard.type('uno-line', { delay: 5 });
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('dos-line', { delay: 5 });
  // Two lines in the prompt box, and nothing sent: the session stays idle.
  await expect.poll(() => text(page, id)).toMatch(/uno-line[^\n]*\n[^\n]*dos-line/);
  await page.waitForTimeout(2000);
  await expect(status).toHaveAttribute('data-claude-state', 'idle');

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy());
  await app.close().catch(() => undefined);
});

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';

/** The renderer's hooks, as seen from page.evaluate. */
declare const window: {
  atelier: { invoke(channel: string, ...args: unknown[]): Promise<unknown> };
};

/**
 * A move Windows refuses because another program works in the project's folder (the case that used to fail and
 * throw the work away): the move waits and says so on the dialog, the card, the tab, the pane and the library
 * button; it names the program; it goes on with Retry once the program is gone. A failure stays on the card until
 * it is dismissed.
 */
const root = resolve(__dirname, '../..');
const base = mkdtempSync(join(tmpdir(), 'atelier-e2e-move-'));
const userData = join(base, 'profile');
const project = join(base, 'desk', 'busyapp');
const shelf = join(base, 'Shelf');
const shots = process.env.ATELIER_E2E_SHOTS;
for (const d of [join(project, 'src'), shelf]) mkdirSync(d, { recursive: true });
writeFileSync(join(project, 'package.json'), JSON.stringify({ description: 'A busy app' }));
writeFileSync(join(project, 'src', 'main.ts'), 'export {};');

let holder: ChildProcess | null = null;
test.afterAll(() => {
  holder?.kill();
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* a crashed app may still hold files */
  }
});

test.skip(process.platform !== 'win32', 'Windows refuses to rename a folder a process works in');

test('a move blocked by a program in the folder waits, shows it everywhere and goes on with Retry', async () => {
  test.setTimeout(180_000);
  const app = await electron.launch({
    args: [root],
    cwd: root,
    env: { ...process.env, ATELIER_USER_DATA: userData },
  });
  const page = await app.firstWindow();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForSelector('header');
  const invoke = (channel: string, ...args: unknown[]) =>
    page.evaluate(([c, a]) => window.atelier.invoke(c as string, ...(a as unknown[])), [
      channel,
      args,
    ] as const);
  const card = () => page.locator('[data-entry]').filter({ hasText: 'busyapp' }).first();
  const shot = async (name: string) => shots && (await page.screenshot({ path: join(shots, name + '.png') }));

  await invoke('library:add', [project]);
  await invoke('library:update', { op: 'folderAdd', id: 'f1', path: shelf });
  await card().dblclick();
  await expect(page.getByRole('tab', { name: 'busyapp' })).toBeVisible();

  // A program outside Atelier works in the folder and keeps a file open (Atelier can't stop it).
  holder = spawn(
    process.execPath,
    ['-e', "require('fs').openSync('package.json','r');setInterval(()=>{},1e3)"],
    {
      cwd: project,
      stdio: 'ignore',
    },
  );

  await page.locator('header button[aria-label]').first().click(); // the logo: library
  await card().click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^(Move…|Mover…)$/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(join(shelf, 'busyapp'));
  await dialog.getByRole('button', { name: /Move project|Mover proyecto/ }).click();

  // It waits instead of failing, and names the program.
  await expect(dialog).toContainText(/Waiting: the folder is in use|Esperando: la carpeta está en uso/, {
    timeout: 60_000,
  });
  await expect(dialog).toContainText(/Programs using it: .*Node|Programas que la usan: .*Node/i, {
    timeout: 30_000,
  });
  await shot('1-dialog-blocked');

  // In the background: the card, the library button, the tab and the pane tell about it.
  await dialog.getByRole('button', { name: /Keep going in the background|Seguir en segundo plano/ }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card()).toContainText(/Waiting: the folder is in use|Esperando: la carpeta está en uso/);
  await expect(page.locator('header button[aria-label]').first()).toHaveAttribute(
    'title',
    /Moving "busyapp"|Moviendo «busyapp»/,
  );
  await shot('2-card-blocked');
  await page.getByRole('tab', { name: 'busyapp' }).dispatchEvent('pointerdown', { button: 0 });
  await expect(page.getByRole('tab', { name: 'busyapp' })).toHaveAttribute('title', /in use|en uso/);
  const pane = page.locator('main section').first();
  await expect(pane).toContainText(/Waiting: the folder is in use|Esperando: la carpeta está en uso/);
  await page.waitForTimeout(1000); // the overlay fades in
  await shot('3-tab-pane-blocked');

  // The pane's button opens the same move again; Retry once the program is gone.
  await pane.getByRole('button', { name: /Show progress|Ver progreso/ }).click();
  await expect(dialog).toContainText(/Waiting: the folder is in use|Esperando: la carpeta está en uso/);
  holder.kill();
  await new Promise((r) => setTimeout(r, 1000));
  await dialog.getByRole('button', { name: /^(Retry|Reintentar)$/ }).click();
  await expect(dialog).toContainText(/Project moved|Proyecto movido/, { timeout: 60_000 });
  await dialog.getByRole('button', { name: /^(Close|Cerrar)$/ }).click();
  expect(existsSync(join(shelf, 'busyapp', 'package.json'))).toBe(true);
  expect(existsSync(project)).toBe(false);

  // A failed move stays on its card (and as a dot on the library button) until dismissed.
  const entryId = (await invoke('library:load')) as { entries: { id: string; name: string }[] };
  const id = entryId.entries.find((e) => e.name === 'busyapp')!.id;
  await app.evaluate(
    ({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0]!.webContents.send('move:progress', p),
    {
      id: 'mfake',
      entryId: id,
      phase: 'failed',
      source: join(shelf, 'busyapp'),
      destination: join(base, 'elsewhere', 'busyapp'),
      error: 'no-space',
    },
  );
  await page.locator('header button[aria-label]').first().click();
  await expect(card()).toContainText(/the destination drive is full|no hay espacio/);
  await page.waitForTimeout(5000); // longer than a finished move stays
  await expect(card()).toContainText(/the destination drive is full|no hay espacio/);
  await shot('4-card-failed');
  await card()
    .getByRole('button', { name: /^(Dismiss|Descartar)$/ })
    .click();
  await expect(card()).not.toContainText(/the destination drive is full|no hay espacio/);

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy());
  await app.close().catch(() => undefined);
});

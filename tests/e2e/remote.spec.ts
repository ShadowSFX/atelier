import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

/** The renderer's inspection hook (src/renderer/terminal/registry.ts), as seen from page.evaluate. */
declare const window: {
  __atelier?: { ids(): string[]; text(id: string, lines?: number): string | null };
  atelier: { invoke(channel: string, ...args: unknown[]): Promise<unknown> };
};

/**
 * Two Ateliers on this computer: A lets others connect (loopback, a test password), B connects to it, works on A's
 * terminals, goes back to its own, and reconnects with its saved device token.
 */
const root = resolve(__dirname, '../..');
const base = mkdtempSync(join(tmpdir(), 'atelier-remote-e2e-'));
const dataA = join(base, 'A');
const dataB = join(base, 'B');
const projA = join(base, 'host-proj');
const projB = join(base, 'client-proj');
const downloadsB = join(base, 'downloads-B');
for (const d of [dataA, dataB, projA, projB]) mkdirSync(d);
const PASSWORD = 'correct horse battery';

test.afterAll(() => {
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* a crashed app may still hold files */
  }
});

async function launch(
  userData: string,
  env: Record<string, string> = {},
): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [root],
    cwd: root,
    env: { ...process.env, ATELIER_USER_DATA: userData, ...env },
  });
  const page = await app.firstWindow();
  await page.waitForSelector('header');
  return { app, page };
}
const openProject = (app: ElectronApplication, dir: string) =>
  app.evaluate(
    ({ BrowserWindow }, d) => BrowserWindow.getAllWindows()[0]!.webContents.send('app:open-project', d),
    dir,
  );
const ids = (page: Page) => page.evaluate(() => window.__atelier?.ids() ?? []);
const text = (page: Page, id: string) => page.evaluate((i) => window.__atelier?.text(i) ?? '', id);
const waitText = (page: Page, id: string, re: RegExp) =>
  expect.poll(() => text(page, id), { timeout: 30_000, message: `terminal text matching ${re}` }).toMatch(re);
async function typeIn(page: Page, line: string): Promise<void> {
  await page.locator('main section').first().click();
  await page.keyboard.type(line, { delay: 2 });
  await page.keyboard.press('Enter');
}
const chip = (page: Page) =>
  page.getByRole('button', {
    name: /^(Trabajando en este equipo|Working on this computer|Conectado a|Connected to)/,
  });
const connection = (page: Page) =>
  page
    .evaluate(() => window.atelier.invoke('remote:connection') as Promise<{ state: string }>)
    .then((c) => c.state)
    // Connecting reloads the window: asked again once it is back.
    .catch(() => 'reloading');

test('connect to another Atelier, work on its terminals, come back to this one', async () => {
  test.setTimeout(240_000);
  const A = await launch(dataA, { ATELIER_REMOTE_LISTEN: '127.0.0.1:0', ATELIER_REMOTE_PASSWORD: PASSWORD });
  await openProject(A.app, projA);
  await expect.poll(async () => (await ids(A.page)).length).toBe(1);
  const [termA] = await ids(A.page);
  await waitText(A.page, termA!, /host-proj/);
  await typeIn(A.page, "$where = 'on-A'");
  const { port, fingerprint } = JSON.parse(readFileSync(join(dataA, 'remote', 'listening.json'), 'utf8')) as {
    port: number;
    fingerprint: string;
  };

  const B = await launch(dataB, { ATELIER_DOWNLOADS: downloadsB });
  await openProject(B.app, projB);
  await expect.poll(async () => (await ids(B.page)).length).toBe(1);
  const [termB] = await ids(B.page);
  await waitText(B.page, termB!, /client-proj/);
  await typeIn(B.page, "$where = 'on-B'");

  // ── Connect: the address, then the fingerprint to compare, then the password.
  await chip(B.page).click();
  await B.page.getByRole('menuitem', { name: /Conectar a otro Atelier|Connect to another Atelier/ }).click();
  const dialog = B.page.getByRole('dialog');
  await dialog.getByRole('textbox').first().fill(`127.0.0.1:${port}`);
  await dialog.locator('input[type=password]').fill(PASSWORD);
  await dialog.getByRole('button', { name: /^(Conectar|Connect)$/ }).click();
  const trust = B.page.getByRole('dialog');
  await expect(trust.getByRole('heading')).toHaveText(/¿Es este el equipo\?|Is this the computer\?/);
  await expect(trust.getByLabel(fingerprint)).toContainText(fingerprint.split(':').slice(0, 4).join(''));
  await trust.getByRole('button', { name: /Coinciden, confiar|They match, trust it/ }).click();

  // ── B now shows A: its project, its terminal (the same shell: its variable).
  await expect(B.page.getByRole('tab', { name: 'host-proj' })).toBeVisible({ timeout: 30_000 });
  await expect(B.page.getByRole('tab', { name: 'client-proj' })).toHaveCount(0);
  await expect(chip(B.page)).toHaveAccessibleName(/Conectado a|Connected to/);
  await expect.poll(async () => await ids(B.page)).toEqual([termA]);
  await waitText(B.page, termA!, /host-proj/);
  await typeIn(B.page, '"REMOTE-$where"');
  await waitText(B.page, termA!, /REMOTE-on-A/);
  await waitText(A.page, termA!, /REMOTE-on-A/); // typed in B, ran on A
  // The status bar shows A's figures (A samples them while a remote client looks).
  await expect(B.page.locator('footer').getByText(/^CPU$/)).toBeVisible({ timeout: 15_000 });

  // ── A new project on A, from B: A's folders in the picker, a new folder there, opened as a project.
  await B.page.getByRole('button', { name: /^(Agregar proyecto|Add project)/ }).click();
  const picker = B.page.getByRole('dialog');
  await expect(picker.getByText(/Elegir una carpeta en|Choose a folder on/)).toBeVisible();
  // It starts at A's home: down to the test's folder, one double-click per level.
  for (const part of relative(homedir(), base).split(sep)) {
    // A folder can hold thousands (Temp): the filter narrows it on A before the list is cut.
    await picker.getByRole('textbox').fill(part);
    await picker.getByRole('option', { name: part, exact: true }).dblclick();
  }
  await expect(picker.getByRole('option', { name: 'host-proj', exact: true })).toBeVisible();
  await picker.getByRole('button', { name: /Nueva carpeta|New folder/ }).click();
  const prompt = B.page.getByRole('dialog').filter({ hasText: /Nombre de la carpeta nueva|New folder name/ });
  await prompt.getByRole('textbox').fill('made-from-B');
  await prompt.getByRole('textbox').press('Enter');
  await picker.getByRole('button', { name: /Elegir «made-from-B»|Choose “made-from-B”/ }).click();
  await expect(B.page.getByRole('tab', { name: 'made-from-B' })).toBeVisible({ timeout: 30_000 });
  expect(existsSync(join(base, 'made-from-B'))).toBe(true); // made by A, in A's folders
  // A sees the new project too: one workspace, two windows.
  await expect(A.page.getByRole('tab', { name: 'made-from-B' })).toBeVisible({ timeout: 30_000 });

  // ── A file of B dropped or pasted into A's terminal: copied to A first.
  const local = join(base, 'from-b.txt');
  writeFileSync(local, 'hello from B');
  const [sent] = (await B.page.evaluate(
    (p) => window.atelier.invoke('files:to-host', [p]),
    local,
  )) as string[];
  expect(sent).toContain(join(dataA, 'uploads'));
  expect(readFileSync(sent!, 'utf8')).toBe('hello from B');

  // ── The explorer: A's project files in B's window; fetched into B's Downloads/<project>, sent back, renamed, deleted.
  writeFileSync(join(projA, 'readme.txt'), 'line1\r\nline2\n');
  await B.page.getByRole('tab', { name: 'host-proj' }).click();
  await B.page.getByRole('button', { name: /Archivos del host|The host's files/ }).click();
  const tree = B.page.getByRole('tree');
  const row = (name: string) => tree.getByRole('treeitem').filter({ hasText: name });
  await expect(row('readme.txt')).toBeVisible({ timeout: 15_000 });
  await row('readme.txt').click({ button: 'right' });
  await B.page.getByRole('menuitem', { name: /^(Descargar|Download)/ }).click();
  const fetched = join(downloadsB, 'host-proj', 'readme.txt');
  await expect.poll(() => existsSync(fetched), { timeout: 30_000 }).toBe(true);
  expect(readFileSync(fetched, 'utf8')).toBe('line1\r\nline2\n'); // byte for byte, line ends kept
  // Again: the name is taken in Downloads/host-proj, B asks.
  await row('readme.txt').click({ button: 'right' });
  await B.page.getByRole('menuitem', { name: /^(Descargar|Download)/ }).click();
  const ask = B.page.getByRole('alertdialog');
  await expect(ask).toContainText('readme.txt');
  await ask.getByRole('button', { name: /Mantener ambos|Keep both/ }).click();
  await expect
    .poll(() => existsSync(join(downloadsB, 'host-proj', 'readme (1).txt')), { timeout: 30_000 })
    .toBe(true);

  // A folder of B sent into A's project (what a drop on the panel does).
  const pkg = join(base, 'pkg-from-B');
  mkdirSync(join(pkg, 'inner'), { recursive: true });
  writeFileSync(join(pkg, 'inner', 'deep.txt'), 'deep');
  const plan = (await B.page.evaluate(
    ([sources, destDir]) => window.atelier.invoke('files:plan-upload', { sources, destDir }),
    [[pkg], projA] as const,
  )) as { planId: string; conflicts: number[]; files: number };
  expect(plan).toMatchObject({ conflicts: [], files: 1 });
  await B.page.evaluate((id) => window.atelier.invoke('files:start', id, {}), plan.planId);
  await expect
    .poll(() => existsSync(join(projA, 'pkg-from-B', 'inner', 'deep.txt')), { timeout: 30_000 })
    .toBe(true);
  await expect(row('pkg-from-B')).toBeVisible({ timeout: 15_000 }); // listed again once it ended

  // Rename (F2) and delete (Supr) on A, from B.
  await row('readme.txt').click();
  await B.page.keyboard.press('F2');
  const rename = B.page.getByRole('dialog').filter({ hasText: /Nuevo nombre|New name/ });
  await rename.getByRole('textbox').fill('leeme.txt');
  await rename.getByRole('textbox').press('Enter');
  await expect.poll(() => existsSync(join(projA, 'leeme.txt')), { timeout: 15_000 }).toBe(true);
  await row('leeme.txt').click();
  await B.page.keyboard.press('Delete');
  await B.page
    .getByRole('dialog')
    .getByRole('button', { name: /^(Eliminar|Delete)$/ })
    .click();
  await expect.poll(() => existsSync(join(projA, 'leeme.txt')), { timeout: 15_000 }).toBe(false);
  await expect(row('leeme.txt')).toHaveCount(0);
  // The project's own folder can't be deleted from the explorer.
  const refused = (await B.page.evaluate((p) => window.atelier.invoke('fs:delete', [p]), projA)) as {
    error?: string;
  }[];
  expect(refused[0]!.error).toBe('protected');
  await B.page.getByRole('button', { name: /Archivos del host|The host's files/ }).click();

  // ── Back to this computer: B's own project and shell, as they were.
  await chip(B.page).click();
  await B.page.getByRole('menuitem', { name: /Volver a este equipo|Back to this computer/ }).click();
  await expect(B.page.getByRole('tab', { name: 'client-proj' })).toBeVisible({ timeout: 30_000 });
  await expect(B.page.getByRole('tab', { name: 'host-proj' })).toHaveCount(0);
  await expect.poll(async () => await ids(B.page)).toEqual([termB]);
  await typeIn(B.page, '"LOCAL-$where"');
  await waitText(B.page, termB!, /LOCAL-on-B/);

  // ── A saved computer: back in without the password (the device token).
  await chip(B.page).click();
  await B.page.getByRole('menuitem', { name: /127\.0\.0\.1/ }).click();
  await expect(B.page.getByRole('tab', { name: 'host-proj' })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => connection(B.page)).toBe('connected');

  // ── A disconnects it: B stays out until it connects again. A removes its access: B says so.
  const status = (await A.page.evaluate(() => window.atelier.invoke('remote:status'))) as {
    clients: { id: string }[];
    devices: { id: string }[];
  };
  expect(status.clients).toHaveLength(1);
  await A.page.evaluate((id) => window.atelier.invoke('remote:kick', id), status.clients[0]!.id);
  // Disconnected on purpose: it stays out until the user connects again (no password: the device token).
  const kicked = B.page
    .getByRole('status')
    .filter({ hasText: /desconectó a este equipo|disconnected this computer/ });
  await expect(kicked).toBeVisible({ timeout: 30_000 });
  await kicked.getByRole('button', { name: /Conectar de nuevo|Connect again/ }).click();
  await expect.poll(() => connection(B.page), { timeout: 30_000 }).toBe('connected');
  await expect(B.page.getByRole('tab', { name: 'host-proj' })).toBeVisible({ timeout: 30_000 });
  await A.page.evaluate((id) => window.atelier.invoke('remote:revoke', id), status.devices[0]!.id);
  await expect(B.page.getByRole('status').filter({ hasText: /ya no acepta|no longer accepts/ })).toBeVisible({
    timeout: 30_000,
  });
  await B.page
    .getByRole('status')
    .getByRole('button', { name: /Volver a este equipo|Back to this computer/ })
    .click();
  await expect(B.page.getByRole('tab', { name: 'client-proj' })).toBeVisible({ timeout: 30_000 });

  for (const x of [B, A]) {
    await x.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy());
    await x.app.close().catch(() => undefined);
  }
});

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

/** The renderer's inspection hook (src/renderer/terminal/registry.ts), as seen from page.evaluate. */
declare const window: {
  __atelier?: { ids(): string[]; text(id: string, lines?: number): string | null };
  atelier: { invoke(channel: string, ...args: unknown[]): Promise<unknown> };
};

/**
 * A real Linux server (atelier-server, set up with "sudo atelier-server setup"): this computer's Atelier connects
 * to it, works in a project on it, uses a terminal's browser there, and lives through the server restarting,
 * updating when idle and revoking the device. Runs only against a server given in the environment:
 *   ATELIER_SERVER_ADDRESS (host:port), ATELIER_SERVER_PASSWORD, ATELIER_SERVER_SSH (user@host, passwordless sudo).
 */
const ADDRESS = process.env.ATELIER_SERVER_ADDRESS;
const PASSWORD = process.env.ATELIER_SERVER_PASSWORD;
const SSH = process.env.ATELIER_SERVER_SSH;
test.skip(!ADDRESS || !PASSWORD || !SSH, 'no Linux server given (ATELIER_SERVER_ADDRESS, _PASSWORD, _SSH)');

const root = resolve(__dirname, '../..');
const base = mkdtempSync(join(tmpdir(), 'atelier-server-e2e-'));
const userData = join(base, 'client');
mkdirSync(userData);
const PROJECT = `e2e-${Date.now().toString(36)}`;
/** A page served from the server's terminal (earlier runs' servers may still run in their terminals). */
const WEB_PORT = 20_000 + Math.floor(Math.random() * 20_000);

let app: ElectronApplication | null = null;
test.afterAll(async () => {
  // A failed run still lets go of the window (its terminals stay on the server, as they should).
  await app
    ?.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.destroy())
    .catch(() => undefined);
  await app?.close().catch(() => undefined);
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* a crashed app may still hold files */
  }
});

/** A command on the server, as root (sudo -n). */
const onServer = (cmd: string): string =>
  execFileSync('ssh', ['-o', 'BatchMode=yes', SSH!, `sudo -n ${cmd}`], { encoding: 'utf8', timeout: 60_000 });
const serverStatus = () =>
  JSON.parse(onServer('atelier-server status --json')) as {
    pid: number;
    restartPending: boolean;
    clients: { id: string }[];
    devices: { id: string; name: string }[];
    fingerprint: string;
    user: string;
  };

const ids = (page: Page) => page.evaluate(() => window.__atelier?.ids() ?? []);
const text = (page: Page, id: string) => page.evaluate((i) => window.__atelier?.text(i) ?? '', id);
const waitText = (page: Page, id: string, re: RegExp, timeout = 30_000) =>
  expect.poll(() => text(page, id), { timeout, message: `terminal text matching ${re}` }).toMatch(re);
async function typeIn(page: Page, line: string): Promise<void> {
  await page.locator('main section .xterm').first().click();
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
    .catch(() => 'reloading');

test('this Atelier on a Linux server: a project, a terminal, its browser, restarts and revoking', async () => {
  test.setTimeout(420_000);
  const before = serverStatus();
  app = await electron.launch({
    args: [root],
    cwd: root,
    env: { ...process.env, ATELIER_USER_DATA: userData },
  });
  const page = await app.firstWindow();
  await page.waitForSelector('header');

  // ── Connect: address and password, then the fingerprint the server's "status" shows.
  await chip(page).click();
  await page.getByRole('menuitem', { name: /Conectar a otro Atelier|Connect to another Atelier/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').first().fill(ADDRESS!);
  await dialog.locator('input[type=password]').fill(PASSWORD!);
  await dialog.getByRole('button', { name: /^(Conectar|Connect)$/ }).click();
  const trust = page.getByRole('dialog');
  await expect(trust.getByLabel(before.fingerprint)).toBeVisible({ timeout: 30_000 });
  await trust.getByRole('button', { name: /Coinciden, confiar|They match, trust it/ }).click();
  await expect.poll(() => connection(page), { timeout: 30_000 }).toBe('connected');
  const info = (await page.evaluate(() => window.atelier.invoke('host:info'))) as {
    platform: string;
    home: string;
  };
  expect(info.platform).toBe('linux');
  expect(info.home).toBe(`/home/${before.user}`);
  // The chip says it is a server (a glyph, its own label).
  await expect(chip(page)).toHaveAccessibleName(/Conectado al servidor|Connected to the server/);
  if (process.env.ATELIER_SERVER_SHOT)
    await page.locator('header').screenshot({ path: process.env.ATELIER_SERVER_SHOT });

  // ── A new project in the server's home, made from here with the folder picker (earlier runs' projects stay open
  // there, with their terminals: this one's is the new one).
  const earlier = new Set(await ids(page));
  await page
    .getByRole('button', { name: /^(Agregar proyecto|Add project)/ })
    .first()
    .click();
  const picker = page.getByRole('dialog');
  await expect(picker.getByText(/Elegir una carpeta en|Choose a folder on/)).toBeVisible();
  await picker.getByRole('button', { name: /Nueva carpeta|New folder/ }).click();
  const prompt = page.getByRole('dialog').filter({ hasText: /Nombre de la carpeta nueva|New folder name/ });
  await prompt.getByRole('textbox').fill(PROJECT);
  await prompt.getByRole('textbox').press('Enter');
  await picker.getByRole('button', { name: new RegExp(`(Elegir «${PROJECT}»|Choose “${PROJECT}”)`) }).click();
  await expect(page.getByRole('tab', { name: PROJECT })).toBeVisible({ timeout: 30_000 });
  const fresh = async () => (await ids(page)).filter((i) => !earlier.has(i));
  await expect.poll(async () => (await fresh()).length, { timeout: 30_000 }).toBe(1);
  const [term] = await fresh();

  // ── Its terminal is a shell on the server, in the project.
  await typeIn(page, 'echo "ON-$(uname -s)-$(whoami)-$(basename $PWD)"');
  await waitText(page, term!, new RegExp(`ON-Linux-${before.user}-${PROJECT}`));

  // ── Its browser runs on the server too: localhost is the server (a page served from the terminal).
  await typeIn(page, `python3 -m http.server ${WEB_PORT} --bind 127.0.0.1`);
  await waitText(page, term!, new RegExp(`Serving HTTP on 127\\.0\\.0\\.1 port ${WEB_PORT}`));
  await page.getByRole('button', { name: /Navegador de esta terminal|This terminal's browser/ }).click();
  const panel = page.getByLabel(/Navegador de esta terminal|This terminal's browser/).last();
  const address = panel.getByRole('textbox', { name: /Dirección o búsqueda|Address or search/ });
  await expect(address).toBeVisible({ timeout: 60_000 });
  await address.click();
  await address.fill(`localhost:${WEB_PORT}`);
  await address.press('Enter');
  await expect(panel.getByRole('tab', { selected: true })).toHaveText(/Directory listing/, {
    timeout: 60_000,
  });
  await expect(panel.locator('img')).toHaveAttribute('src', /^data:image\/jpeg;base64,/, { timeout: 30_000 });
  // No DevTools port on the server: the browser is driven over a pipe.
  expect(onServer('ss -ltnp | grep -c chrom || true').trim()).toBe('0');
  await page.locator('main section .xterm').first().click();
  await page.keyboard.press('Control+C');

  // ── The server restarts (systemctl): this window reconnects and the terminal's screen comes back.
  await typeIn(page, 'echo BEFORE-RESTART');
  await waitText(page, term!, /BEFORE-RESTART/);
  onServer('systemctl restart atelier-server');
  await expect.poll(() => connection(page), { timeout: 60_000 }).toBe('connected');
  await waitText(page, term!, /BEFORE-RESTART/, 60_000);
  expect(serverStatus().pid).not.toBe(before.pid);

  // ── An update waiting (restart-when-idle): not while this window is connected and a program runs.
  await typeIn(page, 'sleep 45');
  const running = serverStatus();
  onServer('atelier-server restart-when-idle');
  expect(serverStatus().restartPending).toBe(true);
  // Back to this computer: nobody connected; it still waits for sleep to end, then restarts.
  await chip(page).click();
  await page.getByRole('menuitem', { name: /Volver a este equipo|Back to this computer/ }).click();
  await expect.poll(() => connection(page), { timeout: 30_000 }).toBe('local');
  await new Promise((r) => setTimeout(r, 20_000));
  expect(serverStatus().pid).toBe(running.pid);
  await expect
    .poll(
      () => {
        try {
          return serverStatus().pid;
        } catch {
          return running.pid; // restarting right now
        }
      },
      { timeout: 120_000, intervals: [3_000] },
    )
    .not.toBe(running.pid);

  // ── Back in with the saved device token, then the server revokes this device: the window says so.
  await chip(page).click();
  await page.getByRole('menuitem', { name: new RegExp(ADDRESS!.replace(/[.:]/g, '\\$&')) }).click();
  await expect.poll(() => connection(page), { timeout: 30_000 }).toBe('connected');
  await expect(page.getByRole('tab', { name: PROJECT })).toBeVisible({ timeout: 30_000 });
  const devices = serverStatus().devices;
  expect(devices.length).toBeGreaterThan(0);
  onServer(`atelier-server revoke ${devices[devices.length - 1]!.id}`);
  await expect(page.getByRole('status').filter({ hasText: /ya no acepta|no longer accepts/ })).toBeVisible({
    timeout: 30_000,
  });

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy());
  await app.close().catch(() => undefined);
  app = null;
});

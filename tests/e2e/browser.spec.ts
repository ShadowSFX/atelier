import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electronPath from 'electron';
import WebSocket from 'ws';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';

/** The renderer's inspection hook (src/renderer/terminal/registry.ts), as seen from page.evaluate. */
declare const window: { __atelier?: { ids(): string[] } };

type HostHook = {
  __atelierHost: {
    browser: { endpoint(id: string): Promise<string>; stop(id: string): void };
    hub: { path: string; issueToken(terminalId: string, projectId: string): string };
    workspace: { get(): { projects: { id: string; terminals: { id: string }[] }[] } };
  };
};

/** Claude Code's side of the atelier-browser MCP server: started as Claude would, kept running for several calls. */
async function mcpSession(
  env: Record<string, string>,
): Promise<{ call(tool: string, args?: Record<string, unknown>): Promise<string>; close(): void }> {
  const child = spawn(electronPath as unknown as string, [join(root, 'out', 'main', 'agent-browser.js')], {
    env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let buf = '';
  let nextId = 1;
  const answers = new Map<number, (v: unknown) => void>();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d: string) => {
    buf += d;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        const m = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
        if (typeof m.id === 'number') answers.get(m.id)?.(m.result ?? m.error);
      } catch {
        /* not JSON-RPC */
      }
    }
  });
  const ask = (method: string, params: unknown) =>
    new Promise<unknown>((resolve) => {
      const id = nextId++;
      answers.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  try {
    await ask('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
  } catch (err) {
    child.kill();
    throw err;
  }
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return {
    call: async (tool, args = {}) => JSON.stringify(await ask('tools/call', { name: tool, arguments: args })),
    close: () => void child.kill(),
  };
}

/** One tool call in a session of its own. */
async function mcpCall(env: Record<string, string>, tool: string): Promise<string> {
  const mcp = await mcpSession(env);
  try {
    return await mcp.call(tool);
  } finally {
    mcp.close();
  }
}

/**
 * Each terminal's own browser: opened from the pane, driven from the panel (address, click, tabs), the same browser
 * its Claude session gets (its DevTools address), and another terminal's browser is another browser.
 */
const root = resolve(__dirname, '../..');
const base = mkdtempSync(join(tmpdir(), 'atelier-browser-'));
const userData = join(base, 'profile');
const proj = join(base, 'web-proj');
mkdirSync(proj);
let server: Server;
let port = 0;

test.beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      '<title>Atelier Test Page</title><button style="position:fixed;inset:0;font-size:40px" onclick="document.title=\'clicked\'">hello</button>',
    );
  });
  // Every interface (IPv4 and IPv6): the browser may resolve localhost to either.
  await new Promise<void>((r) => server.listen(0, () => r()));
  port = (server.address() as { port: number }).port;
});
test.afterAll(() => {
  server?.close();
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* a crashed app may still hold files */
  }
});

/** The pages a CDP client at this address sees (as chrome-devtools-mcp connects: a WebSocket, no /json). */
async function pages(endpoint: string): Promise<{ url: string; type: string }[]> {
  const ws = new WebSocket(endpoint);
  await new Promise((resolve, reject) => (ws.once('open', resolve), ws.once('error', reject)));
  const answer = new Promise<{ result: { targetInfos: { url: string; type: string }[] } }>((resolve) =>
    ws.on('message', (d) => {
      const m = JSON.parse(String(d)) as { id?: number };
      if (m.id === 1) resolve(m as never);
    }),
  );
  ws.send(JSON.stringify({ id: 1, method: 'Target.getTargets' }));
  const { result } = await answer;
  ws.close();
  return result.targetInfos.filter((t) => t.type === 'page');
}

test("a terminal's own browser: shown and used in its pane, the one its Claude session drives", async () => {
  test.setTimeout(180_000);
  const app: ElectronApplication = await electron.launch({
    args: [root],
    cwd: root,
    env: { ...process.env, ATELIER_USER_DATA: userData },
  });
  const page = await app.firstWindow();
  await page.waitForSelector('header');
  await app.evaluate(
    ({ BrowserWindow }, d) => BrowserWindow.getAllWindows()[0]!.webContents.send('app:open-project', d),
    proj,
  );
  await expect.poll(async () => (await page.evaluate(() => window.__atelier!.ids())).length).toBe(1);
  const [id] = await page.evaluate(() => window.__atelier!.ids());

  // ── Open the panel, go to the local page.
  await page.getByRole('button', { name: /Navegador de esta terminal|This terminal's browser/ }).click();
  const panel = page.getByLabel(/Navegador de esta terminal|This terminal's browser/).last();
  const address = panel.getByRole('textbox', { name: /Dirección o búsqueda|Address or search/ });
  await expect(address).toBeVisible({ timeout: 60_000 });
  await expect(panel.getByRole('tab')).toHaveCount(1, { timeout: 60_000 });
  await address.click();
  await address.fill(`localhost:${port}`);
  await address.press('Enter');
  await expect(panel.getByRole('tab', { selected: true })).toHaveText(/Atelier Test Page/, {
    timeout: 30_000,
  });
  // Live frames of the page: lossless on this computer.
  await expect(panel.locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/, { timeout: 30_000 });

  // ── A click in the panel reaches the page.
  const box = (await panel.locator('img').boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(panel.getByRole('tab', { selected: true })).toHaveText(/clicked/, { timeout: 15_000 });

  // ── Claude's browser is this one (the address its MCP server gets): it has the page.
  const endpoint = await app.evaluate(
    (_e, tid) => (globalThis as unknown as HostHook).__atelierHost.browser.endpoint(tid),
    id!,
  );
  expect(endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]{43}$/);
  expect((await pages(endpoint)).map((p) => p.url)).toContain(`http://localhost:${port}/`);
  // Nothing else on this computer can drive it: no debugging port, and the address needs its secret.
  const http = endpoint.replace(/^ws:/, 'http:').replace(/\/devtools\/.*$/, '');
  expect((await fetch(`${http}/json/version`)).status).toBe(404);
  await expect(pages(`${endpoint.slice(0, -4)}AAAA`)).rejects.toThrow();
  const args = await app.evaluate(
    (_e, tid) =>
      (
        globalThis as unknown as {
          __atelierHost: { browser: { instances: Map<string, { proc: { spawnargs: string[] } }> } };
        }
      ).__atelierHost.browser.instances.get(tid)!.proc.spawnargs,
    id!,
  );
  expect(args).toContain('--remote-debugging-pipe');
  expect(args.some((a) => a.startsWith('--remote-debugging-port'))).toBe(false);
  // Another terminal's browser is another browser: it doesn't see this terminal's tabs.
  const other = await app.evaluate(
    (_e) => (globalThis as unknown as HostHook).__atelierHost.browser.endpoint('t-other-terminal'),
    null,
  );
  expect(other).not.toBe(endpoint);
  expect((await pages(other)).map((p) => p.url)).not.toContain(`http://localhost:${port}/`);
  await app.evaluate(
    (_e) => (globalThis as unknown as HostHook).__atelierHost.browser.stop('t-other-terminal'),
    null,
  );

  // ── Claude's MCP server (agent-browser → hub → this terminal's browser) lists this page.
  const hubEnv = await app.evaluate((_e, tid) => {
    const h = (globalThis as unknown as HostHook).__atelierHost;
    const project = h.workspace.get().projects.find((p) => p.terminals.some((t) => t.id === tid))!;
    return { ATELIER_HUB: h.hub.path, ATELIER_TOKEN: h.hub.issueToken(tid, project.id) };
  }, id!);
  const listed = await mcpCall(hubEnv, 'list_pages');
  expect(listed).toContain(`localhost:${port}`);

  // ── Claude emulates a small viewport: Chrome draws that page fitted to the panel and the panel shows its pixels
  // as they are (never stretched again: the blur), a click maps onto the page; once Claude drops it, the page is
  // the panel's size again.
  const frameSize = () =>
    panel.locator('img').evaluate((img: HTMLImageElement) => {
      const r = img.getBoundingClientRect();
      return `${img.naturalWidth}x${img.naturalHeight} drawn ${Math.round(r.width)}x${Math.round(r.height)}`;
    });
  /** The image is drawn one pixel per pixel, with the page's 4:3 shape. */
  const unstretched4to3 = async () => {
    const fs = await frameSize();
    const [nat, drawn] = fs.split(' drawn ');
    const [w, h] = nat!.split('x').map(Number);
    return nat === drawn && Math.abs(w! / h! - 4 / 3) < 0.02;
  };
  const panelSize = () =>
    panel
      .locator('img')
      .evaluate((img) => `${img.parentElement!.clientWidth}x${img.parentElement!.clientHeight}`);
  const full = await panelSize();
  await expect.poll(frameSize).toBe(`${full} drawn ${full}`);
  const mcp = await mcpSession(hubEnv);
  try {
    const listing = await mcp.call('list_pages');
    const pageId = Number(new RegExp(`(\\d+):[^\\d]*?http://localhost:${port}/`).exec(listing)?.[1]);
    expect(pageId, listing).toBeGreaterThan(0);
    const call = (tool: string, args: Record<string, unknown> = {}) => mcp.call(tool, { pageId, ...args });
    expect(await call('emulate', { viewport: '400x300x1' })).not.toMatch(/"isError":true/);
    await expect.poll(unstretched4to3, { timeout: 15_000 }).toBe(true);
    expect(await call('evaluate_script', { function: '() => innerWidth + "x" + innerHeight' })).toContain(
      '400x300',
    );
    // Near its bottom-right corner: the click lands on the page (its button fills it).
    await call('evaluate_script', { function: '() => { document.title = "small"; }' });
    await expect(panel.getByRole('tab', { selected: true })).toHaveText(/small/, { timeout: 15_000 });
    const [dw, dh] = (await frameSize()).split(' drawn ')[1]!.split('x').map(Number);
    const small = (await panel.locator('img').boundingBox())!;
    await page.mouse.click(small.x + dw! - 6, small.y + dh! - 6);
    await expect(panel.getByRole('tab', { selected: true })).toHaveText(/clicked/, { timeout: 15_000 });
    await call('emulate');
    await expect.poll(frameSize, { timeout: 15_000 }).toBe(`${full} drawn ${full}`);
  } finally {
    mcp.close();
  }

  // ── Tabs: a new one, shown; the panel closes (the browser stays for Claude).
  await panel.getByRole('button', { name: /Pestaña nueva|New tab/ }).click();
  await expect(panel.getByRole('tab')).toHaveCount(2, { timeout: 15_000 });
  await page.getByRole('button', { name: /Navegador de esta terminal|This terminal's browser/ }).click();
  await expect(page.getByRole('textbox', { name: /Dirección o búsqueda|Address or search/ })).toHaveCount(0);
  expect((await pages(endpoint)).length).toBe(2);

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.destroy());
  await app.close().catch(() => undefined);
});

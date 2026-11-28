import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import WebSocket from 'ws';
import { chromium, expect, test, type Page } from '@playwright/test';

/** The renderer's inspection hook (src/renderer/terminal/registry.ts), as seen from page.evaluate. */
declare const window: {
  __atelier?: { ids(): string[]; text(id: string): string | null };
  atelier: { invoke(channel: string, ...args: unknown[]): Promise<unknown> };
};

/**
 * The packaged app (npm run dist:win), not the development build: dependencies inside app.asar, node-pty and
 * chrome-devtools-mcp unpacked next to it, the agent scripts run by Atelier.exe as node. Its fuses refuse a debugger
 * on the main process, so it is driven as a user would: started with a folder, its window reached over CDP.
 * Skipped unless ATELIER_PACKAGED_EXE points at release/win-unpacked/Atelier.exe. Installing goes to a scratch folder.
 */
const exe = process.env.ATELIER_PACKAGED_EXE ?? '';
const portable = resolve(dirname(exe), '..', 'Atelier.exe');
test.skip(!exe || !existsSync(exe), 'set ATELIER_PACKAGED_EXE to release/win-unpacked/Atelier.exe');

const base = mkdtempSync(join(tmpdir(), 'atelier-packaged-'));
const userData = join(base, 'profile');
const installDir = join(base, 'Programs', 'Atelier');
const proj = join(base, 'pkg-proj');
mkdirSync(proj);
let server: Server;
let port = 0;
let proc: ChildProcess | null = null;

const freePort = () =>
  new Promise<number>((r) => {
    const s = netServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });

test.beforeAll(async () => {
  server = createServer((_q, r) => r.end('<title>Packaged Page</title>ok'));
  await new Promise<void>((r) => server.listen(0, () => r()));
  port = (server.address() as { port: number }).port;
});
test.afterAll(() => {
  server?.close();
  proc?.kill();
  try {
    // Atelier processes started from the scratch folders (the installed copy, the test's own).
    execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `Get-Process | Where-Object { $_.Path -like '${installDir}*' } | Stop-Process -Force`,
    ]);
  } catch {
    /* none */
  }
  setTimeout(() => rmSync(base, { recursive: true, force: true }), 3000);
});

async function typeLine(page: Page, line: string): Promise<void> {
  await page.locator('main section').first().click();
  await page.keyboard.type(line, { delay: 2 });
  await page.keyboard.press('Enter');
}

test('the packaged app: terminals, remote access, browser and its MCP server, installing', async () => {
  test.setTimeout(240_000);
  const cdp = await freePort();
  proc = spawn(exe, [proj, `--remote-debugging-port=${cdp}`], {
    env: {
      ...process.env,
      ATELIER_USER_DATA: userData,
      ATELIER_REMOTE_LISTEN: '127.0.0.1:0',
      ATELIER_REMOTE_PASSWORD: 'correct horse battery',
      // As if started from the portable exe (installing copies it), into a scratch folder.
      PORTABLE_EXECUTABLE_FILE: portable,
      ATELIER_INSTALL_DIR: installDir,
    },
    stdio: 'ignore',
  });
  let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | null = null;
  await expect
    .poll(
      async () => {
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdp}`).catch(() => null);
        return !!browser;
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  const ctx = browser!.contexts()[0]!;
  await expect.poll(() => ctx.pages().length, { timeout: 30_000 }).toBeGreaterThan(0);
  const page = ctx.pages()[0]!;
  await page.waitForSelector('header');

  // ── The folder it was started with is a project with a working terminal.
  await expect
    .poll(async () => (await page.evaluate(() => window.__atelier?.ids() ?? [])).length, { timeout: 30_000 })
    .toBe(1);
  const [id] = await page.evaluate(() => window.__atelier!.ids());
  await expect
    .poll(() => page.evaluate((i) => window.__atelier!.text(i) ?? '', id!), { timeout: 30_000 })
    .toMatch(/pkg-proj/);

  // ── Remote access: TLS with the certificate it reports, a sign-in.
  const listening = JSON.parse(readFileSync(join(userData, 'remote', 'listening.json'), 'utf8')) as {
    port: number;
    fingerprint: string;
  };
  const welcome = await new Promise<{ t: string }>((res, rej) => {
    const ws = new WebSocket(`wss://127.0.0.1:${listening.port}/`, { rejectUnauthorized: false });
    ws.on('upgrade', (r) => {
      const s = r.socket as unknown as { getPeerCertificate(): { fingerprint256: string } };
      if (s.getPeerCertificate().fingerprint256 !== listening.fingerprint) rej(new Error('fingerprint'));
    });
    ws.on('open', () =>
      ws.send(
        JSON.stringify({
          t: 'hello',
          protocol: 1,
          app: 'test',
          deviceName: 'pkg',
          auth: { kind: 'password', password: 'correct horse battery' },
        }),
      ),
    );
    ws.once('message', (m) => {
      res(JSON.parse(String(m)) as { t: string });
      ws.close();
    });
    ws.on('error', rej);
  });
  expect(welcome.t).toBe('welcome');

  // ── The terminal's browser on the local page; its MCP server, started from this terminal (as Claude would, with
  // the terminal's hub address and token) by Atelier.exe from app.asar, lists it.
  const opened = (await page.evaluate((i) => window.atelier.invoke('browser:open', i), id!)) as {
    ok: boolean;
  };
  expect(opened.ok).toBe(true);
  await page.evaluate(
    ([i, p]) => window.atelier.invoke('browser:command', i, { kind: 'navigate', url: `localhost:${p}` }),
    [id!, port] as const,
  );
  const agent = join(dirname(exe), 'resources', 'app.asar', 'out', 'main', 'agent-browser.js');
  const out = join(base, 'mcp-out.txt');
  const script = join(base, 'mcp.ps1');
  writeFileSync(
    script,
    [
      '$psi = New-Object System.Diagnostics.ProcessStartInfo',
      `$psi.FileName = '${exe}'`,
      `$psi.Arguments = '"${agent}"'`,
      '$psi.UseShellExecute = $false',
      '$psi.RedirectStandardInput = $true',
      '$psi.RedirectStandardOutput = $true',
      '$psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1"',
      '$p = [System.Diagnostics.Process]::Start($psi)',
      `$p.StandardInput.WriteLine('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}')`,
      `$p.StandardInput.WriteLine('{"jsonrpc":"2.0","method":"notifications/initialized"}')`,
      'Start-Sleep -Seconds 2',
      `$p.StandardInput.WriteLine('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_pages","arguments":{}}}')`,
      '$lines = @(); for ($i = 0; $i -lt 2; $i++) { $lines += $p.StandardOutput.ReadLine() }',
      `Set-Content -Path '${out}' -Value ($lines -join [Environment]::NewLine)`,
      '$p.Kill()',
    ].join('\r\n'),
  );
  await typeLine(page, `& '${script}'`);
  await expect
    .poll(() => (existsSync(out) ? readFileSync(out, 'utf8') : ''), { timeout: 90_000 })
    .toContain(`localhost:${port}`);

  // ── Installing: the portable exe and the data copied to the (scratch) programs folder, started from there.
  const info = (await page.evaluate(() => window.atelier.invoke('app:info'))) as {
    install: { state: string };
  };
  expect(info.install.state).toBe('available');
  void page.evaluate(() => window.atelier.invoke('app:install')).catch(() => undefined);
  await expect.poll(() => existsSync(join(installDir, 'Atelier.exe')), { timeout: 60_000 }).toBe(true);
  await expect.poll(() => existsSync(join(installDir, 'Atelier.data')), { timeout: 30_000 }).toBe(true);
  await browser!.close().catch(() => undefined);
});

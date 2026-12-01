import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT_LOCKED, EXIT_RESTART } from '../../src/server/run';
import { DROP_IN } from '../../src/server/paths';

const root = resolve(__dirname, '../..');
const files = ['resources/server', 'resources/deb'].flatMap((d) =>
  readdirSync(join(root, d)).map((f) => join(d, f)),
);
const read = (f: string) => readFileSync(join(root, f), 'utf8');

/** What electron-builder replaces in the .deb scripts (anything else in ${…} fails the build). */
const MACROS = new Set(['executable', 'sanitizedProductName', 'productFilename', 'productName']);

describe("the Linux server's packaged files", () => {
  it('are LF only (sh, systemd and PAM read them on Linux)', () => {
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) expect(read(f).includes('\r'), f).toBe(false);
  });

  it('runs the server with Atelier as node', () => {
    const sh = read('resources/server/atelier-server');
    expect(sh.startsWith('#!/bin/sh\n')).toBe(true);
    expect(sh).toContain(
      'ELECTRON_RUN_AS_NODE=1 exec /opt/Atelier/atelier /opt/Atelier/resources/app.asar/out/main/server.js "$@"',
    );
  });

  it('never starts the unit before setup chose the account, and agrees with the exit codes', () => {
    const unit = read('resources/server/atelier-server.service');
    expect(unit).not.toMatch(/^User=/m);
    expect(unit).toContain(`ConditionPathExists=${DROP_IN}`);
    expect(unit).toContain(`RestartPreventExitStatus=${EXIT_LOCKED}`);
    expect(unit).toMatch(/^Restart=on-failure$/m); // EXIT_RESTART is a failure: systemd starts it again
    expect(EXIT_RESTART).not.toBe(0);
    expect(unit).toContain('RuntimeDirectoryMode=0700');
    // pam_systemd would move the service into a login session (out of its unit).
    expect(read('resources/server/pam-atelier-server')).toContain('common-session-noninteractive');
  });

  it("keeps electron-builder's own install steps and only uses its macros", () => {
    const post = read('resources/deb/after-install.sh');
    const postrm = read('resources/deb/after-remove.sh');
    expect(post).toContain("update-alternatives --install '/usr/bin/${executable}'");
    expect(post).toContain('chrome-sandbox');
    expect(post).toContain('restart-when-idle');
    expect(post).not.toMatch(/systemctl (enable|start)/); // remote access stays off until setup
    expect(postrm).toContain("update-alternatives --remove '${executable}'");
    expect(postrm).toMatch(/remove\|purge\)/);
    for (const text of [post, postrm])
      for (const [, name] of text.matchAll(/\$\{([a-zA-Z]+)\}/g)) expect(MACROS.has(name!), name).toBe(true);
  });
});

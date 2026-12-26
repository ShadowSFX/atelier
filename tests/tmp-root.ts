import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * One temporary folder per test run, removed when the run ends (Playwright's and Vitest's global setup). Tests make
 * their folders with `mkdtempSync(join(tmpdir(), …))`; pointing TEMP/TMP/TMPDIR here before the workers start puts
 * those folders, the app under test's own temporary files and its shells' in it. A spec's own cleanup can fail while a
 * shell or a closing app still works in its folder (the folder stays, empty): the run's removal retries, after every
 * app has exited.
 */
export function runTempRoot(name: string): () => void {
  const root = mkdtempSync(join(tmpdir(), `atelier-${name}-run-`));
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) process.env[key] = root;
  return () => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
    } catch (err) {
      console.warn(`could not remove the test run's folder ${root}:`, err);
    }
  };
}

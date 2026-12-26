import { defineConfig } from '@playwright/test';

/** End-to-end tests drive the built app (run `npm run build` first). */
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 120_000,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: 'test-results',
  globalSetup: './tests/e2e/global-setup.ts',
  // An action that can't happen (an element covered by an overlay) fails with its reason instead of waiting until
  // the test times out.
  use: { actionTimeout: 15_000 },
});

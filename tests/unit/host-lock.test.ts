import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/host/log', () => ({ log: { warn() {}, error() {}, info() {} } }));
process.env.ATELIER_USER_DATA = 'host-lock-test-' + process.pid;
const { acquireHostLock, forwardToHost, hostLockPath } = await import('../../src/host/hostLock');

describe('host lock', () => {
  it('lets one host hold it, forwards later starts to it, and frees it', async () => {
    const got: { argv: string[]; cwd: string }[] = [];
    const first = await acquireHostLock((m) => got.push(m));
    expect(first).not.toBeNull();
    // A second copy can't take it…
    expect(await acquireHostLock(() => undefined)).toBeNull();
    // …it hands over what it was started for.
    expect(await forwardToHost(hostLockPath(), { argv: ['Atelier.exe', 'C:\\proj'], cwd: 'C:\\' })).toBe(
      true,
    );
    await expect.poll(() => got.length).toBe(1);
    expect(got[0]).toEqual({ argv: ['Atelier.exe', 'C:\\proj'], cwd: 'C:\\' });
    first!.release();
    // Free again (the installed copy waits for this with --handoff).
    const again = await acquireHostLock(() => undefined, 2_000);
    expect(again).not.toBeNull();
    again!.release();
  });

  it('is scoped to a throwaway profile', () => {
    expect(hostLockPath()).toMatch(/atelier-host-.*-[0-9a-f]{12}/);
  });
});

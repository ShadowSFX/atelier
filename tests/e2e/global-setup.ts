import { runTempRoot } from '../tmp-root';

/** The run's temporary folder (tests/tmp-root.ts); the function returned is the global teardown. */
export default function globalSetup(): () => void {
  return runTempRoot('e2e');
}

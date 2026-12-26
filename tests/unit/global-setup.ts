import { runTempRoot } from '../tmp-root';

/** The run's temporary folder (tests/tmp-root.ts); the function returned is the global teardown. */
export default function setup(): () => void {
  return runTempRoot('unit');
}

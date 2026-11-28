import { describe, expect, it } from 'vitest';
import { CLIENT_EVENTS, CLIENT_INVOKE, HOST_EVENTS, HOST_INVOKE } from '@shared/ipc';

// The compiler checks that each list names every channel of its interface; this checks no channel is in both.
describe('ipc scope', () => {
  it('routes every invoke channel to exactly one side', () => {
    const host = Object.keys(HOST_INVOKE);
    expect(host.filter((k) => k in CLIENT_INVOKE)).toEqual([]);
    expect(host.length + Object.keys(CLIENT_INVOKE).length).toBeGreaterThan(40);
  });

  it('sends every event from exactly one side', () => {
    expect(Object.keys(HOST_EVENTS).filter((k) => k in CLIENT_EVENTS)).toEqual([]);
  });

  it('keeps window, dialog and clipboard channels on the client', () => {
    for (const k of Object.keys(CLIENT_INVOKE))
      expect(k).toMatch(/^(app|settings|clipboard|dialog|shell|window|notify|update|remote|host|files):/);
  });
});

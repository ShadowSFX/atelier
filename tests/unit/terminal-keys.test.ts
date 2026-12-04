import { describe, expect, it } from 'vitest';
import { shiftEnterInput } from '@shared/terminalKeys';

const key = (
  k: string,
  mods: Partial<Record<'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey', boolean>> = {},
) => ({
  key: k,
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

describe('shiftEnterInput', () => {
  it("types ESC+CR (Claude Code's new line) in a session that takes input", () => {
    for (const state of ['idle', 'busy', 'done'] as const)
      expect(shiftEnterInput(key('Enter', { shiftKey: true }), state)).toBe('\x1b\r');
  });

  it('leaves Shift+Enter to xterm while Claude asks or without a session', () => {
    for (const state of ['waiting', null, undefined] as const)
      expect(shiftEnterInput(key('Enter', { shiftKey: true }), state)).toBeNull();
  });

  it('only for Shift+Enter alone', () => {
    expect(shiftEnterInput(key('Enter'), 'idle')).toBeNull();
    for (const mod of ['ctrlKey', 'altKey', 'metaKey'] as const)
      expect(shiftEnterInput(key('Enter', { shiftKey: true, [mod]: true }), 'idle')).toBeNull();
    expect(shiftEnterInput(key('a', { shiftKey: true }), 'idle')).toBeNull();
    expect(shiftEnterInput(key('Tab', { shiftKey: true }), 'idle')).toBeNull();
  });
});

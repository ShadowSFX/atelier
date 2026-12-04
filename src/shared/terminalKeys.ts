import type { ClaudeState } from './ipc';

/** The parts of a KeyboardEvent read here (shared code has no DOM types). */
interface KeyMods {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/**
 * What Shift+Enter types instead of xterm's \r (the same as Enter): in a Claude Code session, ESC+CR (Alt+Enter),
 * which Claude takes as a new line. Not while it asks (a permission prompt must not get an Esc-led key), and not
 * outside Claude, where shells and editors keep Shift+Enter = Enter. null = let xterm send its own.
 */
export function shiftEnterInput(e: KeyMods, claude: ClaudeState | null | undefined): string | null {
  if (e.key !== 'Enter' || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return null;
  return claude === 'idle' || claude === 'busy' || claude === 'done' ? '\x1b\r' : null;
}

import { SerializeAddon } from '@xterm/addon-serialize';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { Terminal } from '@xterm/headless';

/** DEC private modes the serialize addon leaves out of a snapshot (measured in the F0 spike, ADR 0001). */
const EXTRA_MODES = [1005, 1006, 1015] as const;

/**
 * The host's copy of one terminal's screen: a headless xterm fed with everything the views are sent. It answers
 * read_output, writes the restore snapshots, and serializes the screen for a view that attaches (a reloaded window,
 * a remote client) so it starts from exactly what the shell drew.
 */
export class Screen {
  readonly term: Terminal;
  private readonly serializer = new SerializeAddon();
  private readonly modes = new Set<number>();
  private cursorHidden = false;
  /** Characters written and not parsed yet (the PTY pauses when the parser falls behind). */
  private pendingChars = 0;

  constructor(cols: number, rows: number, scrollback: number, onPending: (n: number) => void) {
    this.term = new Terminal({
      cols: Math.max(2, cols | 0),
      rows: Math.max(1, rows | 0),
      scrollback,
      allowProposedApi: true,
    });
    this.term.loadAddon(this.serializer);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';
    this.onPending = onPending;
    const track = (on: boolean) => (params: (number | number[])[]) => {
      for (const p of params) {
        const mode = typeof p === 'number' ? p : p[0];
        if (mode === 25) this.cursorHidden = !on;
        else if ((EXTRA_MODES as readonly number[]).includes(mode ?? -1)) {
          if (on) this.modes.add(mode!);
          else this.modes.delete(mode!);
        }
      }
      return false; // xterm still handles the mode itself
    };
    this.term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, track(true));
    this.term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, track(false));
    // A full reset (RIS) clears every mode.
    this.term.parser.registerEscHandler({ final: 'c' }, () => {
      this.modes.clear();
      this.cursorHidden = false;
      return false;
    });
  }

  private readonly onPending: (n: number) => void;

  get cols(): number {
    return this.term.cols;
  }

  get rows(): number {
    return this.term.rows;
  }

  write(data: string): void {
    if (!data) return;
    this.pendingChars += data.length;
    this.onPending(this.pendingChars);
    this.term.write(data, () => {
      this.pendingChars -= data.length;
      this.onPending(this.pendingChars);
    });
  }

  resize(cols: number, rows: number): void {
    if (cols >= 2 && rows >= 1 && (cols !== this.term.cols || rows !== this.term.rows))
      this.term.resize(cols, rows);
  }

  /** Resolves once everything written so far is parsed. */
  settle(): Promise<void> {
    return new Promise((resolve) => this.term.write('', resolve));
  }

  /**
   * The screen, scrollback and modes, for a view of the same size to write into a reset xterm. Call after settle():
   * it describes exactly what was written until then.
   */
  serializeForAttach(scrollback: number): string {
    let out = this.serializer.serialize({ scrollback, excludeModes: false });
    for (const m of this.modes) out += `\x1b[?${m}h`;
    if (this.cursorHidden) out += '\x1b[?25l';
    return out;
  }

  /** Screen and recent scrollback with colors, for the restore snapshot (the same options the window used). */
  snapshot(): string {
    return this.serializer.serialize({ scrollback: 1000, excludeAltBuffer: true, excludeModes: true });
  }

  /** The buffer as plain text (wrapped lines joined), the last `maxLines` lines. */
  text(maxLines = Infinity): string {
    const b = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < b.length; i++) {
      const line = b.getLine(i);
      if (!line) continue;
      if (line.isWrapped && lines.length) lines[lines.length - 1] += line.translateToString(true);
      else lines.push(line.translateToString(true));
    }
    while (lines.length && lines[lines.length - 1]!.trim() === '') lines.pop();
    return lines.slice(-maxLines).join('\n');
  }

  dispose(): void {
    this.term.dispose();
  }
}

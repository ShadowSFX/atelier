import { translate, type Lang } from '@shared/i18n';
import type { ClaudeStatus, NotifyIntent, NotifyRequest } from '@shared/ipc';
import { claudeTransition, formatDuration, NotifyThrottle, notifyEnabled } from '@shared/notify';
import type { Settings } from '@shared/settings';
import type { Workspace } from '@shared/workspace';

/**
 * While the window shows another Atelier, this computer's terminals keep running and still notify: their Claude
 * sessions asking or finishing, long commands, bells. Worded and filtered here as the window would (its settings).
 * Clicking one goes back to this computer and shows the terminal.
 */
export class LocalNotices {
  private readonly claude = new Map<string, ClaudeStatus>();
  private readonly throttle = new NotifyThrottle();

  constructor(
    private readonly deps: {
      settings: () => Settings;
      lang: () => Lang;
      workspace: () => Workspace;
      show: (req: NotifyRequest, activate: () => void) => void;
      activate: (terminalId: string) => void;
    },
  ) {}

  handle(channel: string, args: unknown[]): void {
    if (channel === 'claude:status') {
      const s = args[0] as ClaudeStatus;
      const before = this.claude.get(s.terminalId);
      this.claude.set(s.terminalId, s);
      const kind = claudeTransition(before, s);
      if (kind === 'permission') this.notify(s.terminalId, kind, 'notify.permission');
      else if (kind === 'question') this.notify(s.terminalId, kind, 'notify.question');
      else if (kind === 'claudeDone') this.notify(s.terminalId, kind, 'notify.claudeDone');
    } else if (channel === 'notify:intent') {
      const n = args[0] as NotifyIntent;
      const l = this.deps.lang();
      if (n.kind === 'bell') {
        const name = this.names(n.terminalId)?.terminal;
        if (name) this.show(n.terminalId, 'bell', translate(l, 'notify.bell', name));
        return;
      }
      if (n.elapsedMs < this.deps.settings().notifyLongCommandSeconds * 1000) return;
      const d = formatDuration(n.elapsedMs);
      const title =
        n.code !== 0 ? translate(l, 'notify.commandFailed', n.code, d) : translate(l, 'notify.commandOk', d);
      this.show(n.terminalId, 'command', title, n.command);
    }
  }

  private names(id: string): { terminal: string; project: string } | null {
    for (const p of this.deps.workspace().projects) {
      const t = p.terminals.find((x) => x.id === id);
      if (t) return { terminal: t.name, project: p.name };
    }
    return null;
  }

  private notify(
    id: string,
    kind: 'permission' | 'question' | 'claudeDone',
    key: 'notify.permission' | 'notify.question' | 'notify.claudeDone',
  ): void {
    this.show(id, kind, translate(this.deps.lang(), key));
  }

  private show(id: string, kind: NotifyRequest['kind'], title: string, firstLine?: string): void {
    if (!notifyEnabled(this.deps.settings(), kind)) return;
    const names = this.names(id);
    if (!names || !this.throttle.allow(id, kind, Date.now())) return;
    const where = translate(this.deps.lang(), 'notify.where', names.terminal, names.project);
    this.deps.show({ terminalId: id, kind, title, body: firstLine ? `${firstLine}\n${where}` : where }, () =>
      this.deps.activate(id),
    );
  }
}

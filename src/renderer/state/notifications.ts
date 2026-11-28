import type { NotifyIntent, NotifyRequest } from '@shared/ipc';
import {
  claudeTransition,
  formatDuration,
  NotifyThrottle,
  notifyEnabled,
  type NotifyKind,
} from '@shared/notify';
import { api } from '../lib/api';
import { t, useApp } from './app';
import { useRuntime } from './runtime';
import { findTerminal, selectTerminal } from './workspace';

const throttle = new NotifyThrottle();
/** Recent requests, for the end-to-end tests (window.__atelier.notifications()). */
const recent: (NotifyRequest & { shown: boolean })[] = [];

/**
 * Raises a desktop notification for a terminal when the user turned that event on. The body says where it
 * happened ("api in Atelier"), after an optional first line (the command).
 */
export function notify(terminalId: string, kind: NotifyKind, title: string, firstLine?: string): void {
  if (!notifyEnabled(useApp.getState().settings, kind)) return;
  const found = findTerminal(terminalId);
  if (!found) return;
  if (!throttle.allow(terminalId, kind, Date.now())) return;
  const where = t('notify.where', found.terminal.name, found.project.name);
  const req: NotifyRequest = {
    terminalId,
    kind,
    title,
    body: firstLine ? `${firstLine}\n${where}` : where,
  };
  const entry = { ...req, shown: false };
  recent.push(entry);
  if (recent.length > 20) recent.shift();
  void api
    .invoke('notify:show', req)
    .then((shown) => (entry.shown = shown))
    .catch(() => undefined);
}

/** The terminal was closed: forget its throttle. */
export function forgetNotifications(terminalId: string): void {
  throttle.forget(terminalId);
}

/** Something the host saw in a terminal's output: a command that ended, a bell. */
function onIntent(n: NotifyIntent): void {
  if (n.kind === 'bell') {
    const name = findTerminal(n.terminalId)?.terminal.name;
    if (name) notify(n.terminalId, 'bell', t('notify.bell', name));
    return;
  }
  // A command that ran long enough (this window's setting; the host leaves out interactive ones and Claude).
  const s = useApp.getState().settings;
  if (n.elapsedMs < s.notifyLongCommandSeconds * 1000) return;
  const duration = formatDuration(n.elapsedMs);
  const title = n.code !== 0 ? t('notify.commandFailed', n.code, duration) : t('notify.commandOk', duration);
  notify(n.terminalId, 'command', title, n.command);
}

export function recentNotifications(): readonly (NotifyRequest & { shown: boolean })[] {
  return recent;
}

export function initNotifications(): void {
  useRuntime.subscribe((s, prev) => {
    if (s.claude === prev.claude) return;
    for (const [id, status] of Object.entries(s.claude)) {
      if (status === prev.claude[id]) continue;
      const before = prev.claude[id];
      const kind = claudeTransition(before, status);
      if (kind === 'permission') notify(id, kind, t('notify.permission'));
      else if (kind === 'question') notify(id, kind, t('notify.question'));
      else if (kind === 'claudeDone') notify(id, kind, t('notify.claudeDone'));
    }
  });
  api.on('notify:activate', (terminalId) => selectTerminal(terminalId));
  api.on('notify:intent', onIntent);
}

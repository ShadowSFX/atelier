import type { MouseEvent } from 'react';
import { ArrowExit20Regular, PlugConnected20Regular, Server16Regular } from '@fluentui/react-icons';
import { cx } from '../../components/Button';
import { openMenu, useT, type MenuEntry } from '../../state/app';
import { connectTo, disconnectRemote, openConnect, useRemote } from '../../state/remote';
import s from './Remote.module.css';

/**
 * Which computer this window works on: "This computer", or the other Atelier's name. Its menu connects to another
 * one (or a saved one) and goes back.
 */
export function HostChip() {
  const t = useT();
  const conn = useRemote((r) => r.connection);
  const hosts = useRemote((r) => r.hosts);
  const remote = conn.state !== 'local';
  const name = remote ? conn.host.name : t('host.local');
  /** A Linux server without a desktop (atelier-server), not another person's computer. */
  const server = conn.state === 'connected' && conn.info.server === true;
  const label = !remote
    ? t('host.chipLocal')
    : server
      ? t('host.chipServer', name)
      : t('host.chipRemote', name);
  const dot =
    conn.state === 'connected'
      ? s.dotOnline
      : conn.state === 'reconnecting'
        ? s.dotWarn
        : conn.state === 'failed'
          ? s.dotDanger
          : undefined;

  const open = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const current = remote ? conn.host.id : null;
    const items: MenuEntry[] = [];
    if (remote)
      items.push(
        { label: t('host.disconnect'), icon: <ArrowExit20Regular />, run: disconnectRemote },
        'separator',
      );
    items.push({ label: t('host.connect'), icon: <PlugConnected20Regular />, run: () => openConnect() });
    const others = hosts.filter((h) => h.id !== current);
    if (others.length) {
      items.push('separator');
      for (const h of others.slice(0, 8))
        items.push({
          label: h.name,
          shortcut: h.address,
          run: () => {
            if (!h.remembered) return openConnect(h.address);
            // Known and remembered: straight in; anything that needs the user (password, a new certificate)
            // opens the dialog.
            void connectTo({ address: h.address }).then((a) => !a.ok && openConnect(h.address));
          },
        });
    }
    openMenu(r.right - 240, r.bottom + 4, items);
  };

  return (
    <button
      type="button"
      className={cx(s.chip, remote && s.chipRemote)}
      title={label}
      aria-label={label}
      onClick={open}
    >
      <span className={cx(s.dot, dot)} aria-hidden="true" />
      {server && <Server16Regular className={s.chipIcon} aria-hidden="true" />}
      <span className={s.chipName}>{name}</span>
    </button>
  );
}

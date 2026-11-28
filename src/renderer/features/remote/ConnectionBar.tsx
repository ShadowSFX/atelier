import { Button } from '../../components/Button';
import { useT } from '../../state/app';
import { connectTo, disconnectRemote, openConnect, useRemote } from '../../state/remote';
import s from './Remote.module.css';

/** The link to the other computer dropped, or it no longer takes this one: what is happening, and the way out. */
export function ConnectionBar() {
  const t = useT();
  const conn = useRemote((r) => r.connection);
  if (conn.state !== 'reconnecting' && conn.state !== 'failed') return null;
  const text =
    conn.state === 'reconnecting'
      ? t('connection.reconnecting', conn.host.name, conn.attempt)
      : conn.reason === 'kicked'
        ? t('connection.kicked', conn.host.name)
        : conn.reason === 'password'
          ? t('connection.failedPassword', conn.host.name)
          : t('connection.failedDevice', conn.host.name);
  const again = () =>
    void connectTo({ address: conn.host.address }).then((a) => !a.ok && openConnect(conn.host.address));
  return (
    <div className={s.bar} role="status" aria-live="polite">
      <span className={s.barText}>{text}</span>
      {conn.state === 'failed' && conn.reason === 'kicked' && (
        <Button variant="primary" onClick={again}>
          {t('connection.again')}
        </Button>
      )}
      {conn.state === 'failed' && conn.reason !== 'kicked' && (
        <Button variant="primary" onClick={() => openConnect(conn.host.address)}>
          {t('connection.signIn')}
        </Button>
      )}
      <Button onClick={disconnectRemote}>{t('host.disconnect')}</Button>
    </div>
  );
}

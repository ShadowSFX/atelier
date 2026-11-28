import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dismiss12Regular } from '@fluentui/react-icons';
import type { ConnectAnswer } from '@shared/remote';
import { Button, cx, IconButton } from '../../components/Button';
import ui from '../../components/ui.module.css';
import { formatDuration } from '@shared/notify';
import { useT } from '../../state/app';
import { closeConnect, connectTo, forgetHost, useRemote } from '../../state/remote';
import s from './Remote.module.css';

/** "AA:BB:…" in groups of four bytes, to compare by eye. */
function groups(fp: string): string[] {
  const bytes = fp.split(':');
  const out: string[] = [];
  for (let i = 0; i < bytes.length; i += 4) out.push(bytes.slice(i, i + 4).join(''));
  return out;
}

export function ConnectDialog() {
  const connecting = useRemote((r) => r.connecting);
  return connecting ? <Connect initial={connecting.address} /> : null;
}

type Step = { kind: 'form' } | { kind: 'trust'; fingerprint: string; address: string; mismatch: boolean };

function Connect({ initial }: { initial: string }) {
  const t = useT();
  const hosts = useRemote((r) => r.hosts);
  const [address, setAddress] = useState(initial);
  const [password, setPassword] = useState('');
  const [trusted, setTrusted] = useState<string | undefined>(undefined);
  const [step, setStep] = useState<Step>({ kind: 'form' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [askPassword, setAskPassword] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closeConnect();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (askPassword) passwordRef.current?.focus();
  }, [askPassword]);

  const explain = (a: Extract<ConnectAnswer, { ok: false }>): string | null => {
    switch (a.reason) {
      case 'address':
        return t('connect.errAddress');
      case 'password':
        return t('connect.errPassword');
      case 'locked':
        return t('connect.errLocked', formatDuration(a.retryAfterMs ?? 60_000));
      case 'protocol':
        return t('connect.errProtocol');
      case 'disabled':
        return t('connect.errDisabled');
      case 'busy':
        return t('connect.errBusy');
      case 'unreachable':
        return t('connect.errUnreachable', a.message);
      default:
        return null;
    }
  };

  const run = async (trust = trusted) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const a = await connectTo({ address, ...(password ? { password } : {}), ...(trust ? { trust } : {}) });
    setBusy(false);
    if (a.ok) return closeConnect(); // the window reloads on the other computer
    if (a.reason === 'fingerprint' || a.reason === 'mismatch')
      return setStep({
        kind: 'trust',
        fingerprint: a.fingerprint,
        address: a.address,
        mismatch: a.reason === 'mismatch',
      });
    if (a.reason === 'need-password' || a.reason === 'device') {
      setStep({ kind: 'form' });
      return setAskPassword(true);
    }
    if (a.reason === 'password') setAskPassword(true);
    setStep({ kind: 'form' });
    setError(explain(a));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run();
  };

  if (step.kind === 'trust') {
    return (
      <div className={ui.scrim} onPointerDown={(e) => e.target === e.currentTarget && closeConnect()}>
        <div className={ui.dialog} role="dialog" aria-modal="true" aria-labelledby="trust-title">
          <div className={ui.dialogBody}>
            <h2 id="trust-title" className={ui.dialogTitle}>
              {step.mismatch ? t('connect.mismatchTitle') : t('connect.trustTitle')}
            </h2>
            <p className={ui.dialogText}>
              {step.mismatch ? t('connect.mismatchBody', step.address) : t('connect.trustBody', step.address)}
            </p>
            <div
              className={cx(s.fingerprint, step.mismatch && s.fingerprintBad)}
              aria-label={step.fingerprint}
            >
              {groups(step.fingerprint).map((g, i) => (
                <span key={i}>{g}</span>
              ))}
            </div>
          </div>
          <div className={ui.dialogFooter}>
            <Button onClick={closeConnect}>{t('common.cancel')}</Button>
            <Button
              variant={step.mismatch ? 'danger' : 'primary'}
              disabled={busy}
              onClick={() => {
                setTrusted(step.fingerprint);
                void run(step.fingerprint);
              }}
            >
              {step.mismatch ? t('connect.trustNew') : t('connect.trust')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={ui.scrim} onPointerDown={(e) => e.target === e.currentTarget && closeConnect()}>
      <form
        className={ui.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="connect-title"
        onSubmit={submit}
      >
        <div className={ui.dialogBody}>
          <h2 id="connect-title" className={ui.dialogTitle} style={{ marginBottom: 16 }}>
            {t('connect.title')}
          </h2>
          <label className={s.field}>
            <span className={s.fieldLabel}>{t('connect.address')}</span>
            <input
              className={cx(ui.input, s.mono)}
              value={address}
              autoFocus={!initial}
              spellCheck={false}
              placeholder="servidor.tu-red.ts.net"
              onChange={(e) => {
                setAddress(e.target.value);
                setTrusted(undefined);
              }}
            />
            <span className={s.fieldHint}>{t('connect.addressHint')}</span>
          </label>
          {(askPassword || !hosts.some((h) => h.address === address && h.remembered)) && (
            <label className={s.field}>
              <span className={s.fieldLabel}>{t('connect.password')}</span>
              <input
                ref={passwordRef}
                className={ui.input}
                type="password"
                value={password}
                autoFocus={!!initial}
                onChange={(e) => setPassword(e.target.value)}
              />
              <span className={s.fieldHint}>{t('connect.passwordHint')}</span>
            </label>
          )}
          {error && (
            <p className={s.error} role="alert">
              {error}
            </p>
          )}
          {hosts.length > 0 && (
            <div className={s.saved}>
              <span className={s.savedTitle}>{t('host.saved')}</span>
              {hosts.map((h) => (
                <div key={h.id} className={s.savedRow}>
                  <span className={s.savedName}>{h.name}</span>
                  <span className={s.savedAddress}>{h.address}</span>
                  <Button variant="subtle" onClick={() => setAddress(h.address)}>
                    {t('connect.go')}
                  </Button>
                  <IconButton
                    label={t('host.forget', h.name)}
                    size="sm"
                    onClick={() => void forgetHost(h.id)}
                  >
                    <Dismiss12Regular />
                  </IconButton>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className={ui.dialogFooter}>
          <Button onClick={closeConnect}>{t('common.cancel')}</Button>
          <Button variant="primary" type="submit" disabled={busy || !address.trim()}>
            {busy ? t('connect.connecting') : t('connect.go')}
          </Button>
        </div>
      </form>
    </div>
  );
}

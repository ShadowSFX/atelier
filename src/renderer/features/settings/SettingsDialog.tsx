import { Dismiss16Regular } from '@fluentui/react-icons';
import { useEffect, useState, type ReactNode } from 'react';
import { SCHEMES } from '@shared/schemes';
import type { Settings } from '@shared/settings';
import { Button, cx, IconButton } from '../../components/Button';
import { checkForUpdates, installOnThisComputer, saveSettings, useApp, useT } from '../../state/app';
import {
  configureRemote,
  kickClient,
  openFirewall,
  revokeDevice,
  setRemotePassword,
  useRemote,
} from '../../state/remote';
import { relativeTime } from '../../lib/format';
import r from '../remote/Remote.module.css';
import s from './Settings.module.css';

function Row({
  label,
  hint,
  disabled = false,
  children,
}: {
  label: string;
  hint?: string;
  /** Depends on a setting that is off: dimmed, its control disabled (the value is kept). */
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cx(s.row, disabled && s.rowDisabled)} aria-disabled={disabled || undefined}>
      <span className={s.label}>
        <span>{label}</span>
        {hint && <span className={s.hint}>{hint}</span>}
      </span>
      <span className={s.control}>{children}</span>
    </div>
  );
}

function Switch({
  value,
  onChange,
  label,
  disabled = false,
}: {
  value: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={value}
      aria-label={label}
      disabled={disabled}
      className={cx(s.switch, value && s.switchOn)}
      onClick={() => onChange(!value)}
    />
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
}) {
  return (
    <span className={s.segmented} role="radiogroup">
      {options.map(([v, label]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={v === value}
          className={cx(s.segment, v === value && s.segmentOn)}
          onClick={() => onChange(v)}
        >
          {label}
        </button>
      ))}
    </span>
  );
}

function NumberInput({
  value,
  min,
  max,
  step = 1,
  onChange,
  label,
  unit,
  disabled = false,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
  label?: string;
  /** Shown inside the box on the right ("s"), so the box keeps the column's right edge. */
  unit?: string;
  disabled?: boolean;
}) {
  const input = (
    <input
      type="number"
      className={cx(s.number, unit && s.numberWithUnit)}
      value={value}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      aria-label={label}
      onChange={(e) => {
        const v = Number(e.target.value);
        if (Number.isFinite(v) && v >= min && v <= max) onChange(v);
      }}
    />
  );
  if (!unit) return input;
  return (
    <span className={s.unitBox}>
      {input}
      <span className={s.unit} aria-hidden="true">
        {unit}
      </span>
    </span>
  );
}

export function SettingsDialog() {
  const t = useT();
  const open = useApp((st) => st.settingsOpen);
  const st = useApp((x) => x.settings);
  const profiles = useApp((x) => x.profiles);
  const version = useApp((x) => x.version);
  const update = useApp((x) => x.update);
  const install = useApp((x) => x.install);
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => void saveSettings({ [key]: value });
  const close = () => useApp.setState({ settingsOpen: false });

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (!open) return null;
  return (
    <div className={s.scrim} onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className={s.window} role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div className={s.head}>
          <h2 id="settings-title" className={s.title}>
            {t('settings.title')}
          </h2>
          <IconButton label={t('common.close')} onClick={close}>
            <Dismiss16Regular />
          </IconButton>
        </div>
        <div className={s.body}>
          <div className={s.section}>{t('settings.appearance')}</div>
          <Row label={t('settings.theme')}>
            <Segmented
              value={st.theme}
              options={[
                ['system', t('settings.system')],
                ['dark', t('settings.dark')],
                ['light', t('settings.light')],
              ]}
              onChange={(v) => set('theme', v)}
            />
          </Row>
          <Row label={t('settings.language')}>
            <Segmented
              value={st.language}
              options={[
                ['system', t('settings.system')],
                ['es', 'Español'],
                ['en', 'English'],
              ]}
              onChange={(v) => set('language', v)}
            />
          </Row>
          <Row label={t('settings.scheme')}>
            <select
              className={s.select}
              value={st.colorScheme}
              onChange={(e) => set('colorScheme', e.target.value)}
            >
              <option value="auto">{t('settings.schemeAuto')}</option>
              {SCHEMES.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          </Row>
          <Row label={t('settings.tint')}>
            <Switch
              label={t('settings.tint')}
              value={st.tintWithColor}
              onChange={(v) => set('tintWithColor', v)}
            />
          </Row>

          <div className={s.section}>{t('settings.terminal')}</div>
          <Row label={t('settings.defaultProfile')}>
            <select
              className={s.select}
              value={st.defaultProfile}
              onChange={(e) => set('defaultProfile', e.target.value)}
            >
              <option value="">{t('settings.system')}</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Row>
          <Row label={t('settings.font')}>
            <select
              className={s.select}
              value={st.fontFamily}
              onChange={(e) => set('fontFamily', e.target.value)}
            >
              {[
                'Cascadia Code NF',
                'Cascadia Mono',
                'Consolas',
                'JetBrains Mono',
                'Fira Code',
                'DejaVu Sans Mono',
              ].map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </Row>
          <Row label={t('settings.fontSize')}>
            <NumberInput value={st.fontSize} min={8} max={32} onChange={(v) => set('fontSize', v)} />
          </Row>
          <Row label={t('settings.lineHeight')}>
            <NumberInput
              value={st.lineHeight}
              min={1}
              max={2}
              step={0.05}
              onChange={(v) => set('lineHeight', v)}
            />
          </Row>
          <Row label={t('settings.renderer')}>
            <Segmented
              value={st.renderer}
              options={[
                ['gpu', t('settings.rendererGpu')],
                ['subpixel', t('settings.rendererSubpixel')],
              ]}
              onChange={(v) => set('renderer', v)}
            />
          </Row>
          <Row label={t('settings.cursor')}>
            <Segmented
              value={st.cursor}
              options={[
                ['bar', t('settings.cursorBar')],
                ['block', t('settings.cursorBlock')],
                ['underline', t('settings.cursorUnderline')],
              ]}
              onChange={(v) => set('cursor', v)}
            />
          </Row>
          <Row label={t('settings.cursorBlink')}>
            <Switch
              label={t('settings.cursorBlink')}
              value={st.cursorBlink}
              onChange={(v) => set('cursorBlink', v)}
            />
          </Row>
          <Row label={t('settings.scrollback')}>
            <NumberInput
              value={st.scrollback}
              min={0}
              max={200000}
              step={1000}
              onChange={(v) => set('scrollback', v)}
            />
          </Row>
          <Row label={t('settings.powerline')} hint={t('settings.powerlineHint')}>
            <Switch
              label={t('settings.powerline')}
              value={st.powerlinePrompt}
              onChange={(v) => set('powerlinePrompt', v)}
            />
          </Row>

          <div className={s.section}>{t('settings.behavior')}</div>
          <Row label={t('settings.smartCtrlC')}>
            <Switch
              label={t('settings.smartCtrlC')}
              value={st.smartCtrlC}
              onChange={(v) => set('smartCtrlC', v)}
            />
          </Row>
          <Row label={t('settings.copyOnSelect')}>
            <Switch
              label={t('settings.copyOnSelect')}
              value={st.copyOnSelect}
              onChange={(v) => set('copyOnSelect', v)}
            />
          </Row>
          <Row label={t('settings.rightClick')}>
            <Segmented
              value={st.rightClick}
              options={[
                ['menu', t('settings.rightClickMenu')],
                ['copypaste', t('settings.rightClickCopyPaste')],
              ]}
              onChange={(v) => set('rightClick', v)}
            />
          </Row>
          <Row label={t('settings.warnPaste')}>
            <Switch
              label={t('settings.warnPaste')}
              value={st.warnMultilinePaste}
              onChange={(v) => set('warnMultilinePaste', v)}
            />
          </Row>
          <Row label={t('settings.bell')}>
            <Segmented
              value={st.bell}
              options={[
                ['visual', t('settings.bellVisual')],
                ['sound', t('settings.bellSound')],
                ['off', t('settings.bellOff')],
              ]}
              onChange={(v) => set('bell', v)}
            />
          </Row>
          <Row label={t('settings.confirmClose')}>
            <Switch
              label={t('settings.confirmClose')}
              value={st.confirmCloseRunning}
              onChange={(v) => set('confirmCloseRunning', v)}
            />
          </Row>

          <div className={s.section}>{t('settings.claude')}</div>
          <Row label={t('settings.claudeHub')} hint={t('settings.claudeHubHint')}>
            <Switch
              label={t('settings.claudeHub')}
              value={st.claudeHub}
              onChange={(v) => set('claudeHub', v)}
            />
          </Row>
          <Row
            label={t('settings.claudeUsage')}
            hint={st.claudeHub ? t('settings.claudeUsageHint') : t('settings.claudeUsageNeedsHub')}
          >
            <Switch
              label={t('settings.claudeUsage')}
              value={st.showClaudeUsage}
              onChange={(v) => set('showClaudeUsage', v)}
            />
          </Row>

          <div className={s.section}>{t('settings.notifications')}</div>
          <Row label={t('settings.notify')} hint={t('settings.notifyHint')}>
            <Switch
              label={t('settings.notify')}
              value={st.notifications}
              onChange={(v) => set('notifications', v)}
            />
          </Row>
          <Row
            label={t('settings.notifySound')}
            hint={t('settings.notifySoundHint')}
            disabled={!st.notifications}
          >
            <Switch
              label={t('settings.notifySound')}
              value={st.notifySound}
              disabled={!st.notifications}
              onChange={(v) => set('notifySound', v)}
            />
          </Row>
          <Row
            label={t('settings.notifyPermission')}
            hint={st.claudeHub ? t('settings.notifyPermissionHint') : t('settings.notifyNeedsHub')}
            disabled={!st.notifications}
          >
            <Switch
              label={t('settings.notifyPermission')}
              value={st.notifyPermission}
              disabled={!st.notifications}
              onChange={(v) => set('notifyPermission', v)}
            />
          </Row>
          <Row
            label={t('settings.notifyQuestion')}
            hint={st.claudeHub ? t('settings.notifyQuestionHint') : t('settings.notifyNeedsHub')}
            disabled={!st.notifications}
          >
            <Switch
              label={t('settings.notifyQuestion')}
              value={st.notifyQuestion}
              disabled={!st.notifications}
              onChange={(v) => set('notifyQuestion', v)}
            />
          </Row>
          <Row
            label={t('settings.notifyClaudeDone')}
            hint={st.claudeHub ? undefined : t('settings.notifyNeedsHub')}
            disabled={!st.notifications}
          >
            <Switch
              label={t('settings.notifyClaudeDone')}
              value={st.notifyClaudeDone}
              disabled={!st.notifications}
              onChange={(v) => set('notifyClaudeDone', v)}
            />
          </Row>
          <Row label={t('settings.notifyCommand')} disabled={!st.notifications}>
            <Switch
              label={t('settings.notifyCommand')}
              value={st.notifyLongCommand}
              disabled={!st.notifications}
              onChange={(v) => set('notifyLongCommand', v)}
            />
          </Row>
          <Row
            label={t('settings.notifyCommandSeconds')}
            hint={t('settings.notifyCommandSecondsHint')}
            disabled={!st.notifications || !st.notifyLongCommand}
          >
            <NumberInput
              label={t('settings.notifyCommandSeconds')}
              value={st.notifyLongCommandSeconds}
              min={1}
              max={3600}
              unit={t('settings.secondsUnit')}
              disabled={!st.notifications || !st.notifyLongCommand}
              onChange={(v) => set('notifyLongCommandSeconds', v)}
            />
          </Row>
          <Row label={t('settings.notifyBell')} disabled={!st.notifications}>
            <Switch
              label={t('settings.notifyBell')}
              value={st.notifyBell}
              disabled={!st.notifications}
              onChange={(v) => set('notifyBell', v)}
            />
          </Row>

          <div className={s.section}>{t('settings.background')}</div>
          <Row label={t('settings.keepRunning')} hint={t('settings.keepRunningHint')}>
            <Switch
              label={t('settings.keepRunning')}
              value={st.keepRunningInBackground}
              onChange={(v) => set('keepRunningInBackground', v)}
            />
          </Row>
          <Row
            label={t('settings.startAtLogin')}
            hint={t('settings.startAtLoginHint')}
            disabled={!st.keepRunningInBackground}
          >
            <Switch
              label={t('settings.startAtLogin')}
              value={st.startAtLogin}
              disabled={!st.keepRunningInBackground}
              onChange={(v) => set('startAtLogin', v)}
            />
          </Row>
          <Row label={t('settings.browserHeadless')} hint={t('settings.browserHeadlessHint')}>
            <Switch
              label={t('settings.browserHeadless')}
              value={st.browserHeadless}
              onChange={(v) => set('browserHeadless', v)}
            />
          </Row>
          {install.state === 'available' && (
            <Row label={t('settings.install')} hint={t('settings.installHint', install.path)}>
              <Button onClick={() => void installOnThisComputer()}>{t('settings.installButton')}</Button>
            </Row>
          )}
          {install.state === 'installed' && (
            <Row label={t('settings.install')} hint={t('settings.installed', install.path)}>
              <span />
            </Row>
          )}

          <RemoteAccess />
        </div>
        <div className={s.foot}>
          <span>Atelier {version}</span>
          {update.state !== 'unsupported' && (
            <Button
              variant="subtle"
              disabled={update.state === 'checking' || update.state === 'downloading'}
              onClick={checkForUpdates}
            >
              {update.state === 'checking' ? t('update.checking') : t('update.check')}
            </Button>
          )}
          <span className={s.footSpacer} />
          <Button variant="primary" onClick={close}>
            {t('settings.done')}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** "AA:BB:…" in groups of four bytes, to compare by eye with what a connecting computer shows. */
function fingerprintGroups(fp: string): string {
  const bytes = fp.split(':');
  const out: string[] = [];
  for (let i = 0; i < bytes.length; i += 4) out.push(bytes.slice(i, i + 4).join(''));
  return out.join(' ');
}

/** Remote access to this computer: on or off, its password, where it listens, who is connected and who may be. */
function RemoteAccess() {
  const t = useT();
  const st = useRemote((x) => x.admin);
  const platform = useApp((x) => x.platform);
  const remoteWindow = useApp((x) => x.host.remote);
  const lang = useApp((x) => x.lang);
  const [password, setPassword] = useState('');
  // Managed only from this computer's own window (not while it shows another one).
  if (!st || remoteWindow) return null;
  const { config } = st;
  const loopback = config.bind === '127.0.0.1' || config.bind === '::1' || config.bind === 'localhost';
  const where = `${config.bind}:${st.listeningPort ?? config.port}`;
  return (
    <>
      <div className={s.section}>{t('remote.section')}</div>
      <Row
        label={t('remote.enable')}
        hint={st.hasPassword ? t('remote.enableHint') : t('remote.needsPassword')}
      >
        <Switch
          label={t('remote.enable')}
          value={config.enabled}
          onChange={(v) => void configureRemote({ enabled: v })}
        />
      </Row>
      <Row label={t('remote.password')} hint={t('remote.passwordHint')}>
        <form
          className={r.passwordRow}
          onSubmit={(e) => {
            e.preventDefault();
            void setRemotePassword(password).then((ok) => ok && setPassword(''));
          }}
        >
          <input
            className={s.number}
            style={{ width: 150, textAlign: 'left' }}
            type="password"
            value={password}
            aria-label={t('remote.password')}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Button type="submit" disabled={!password}>
            {st.hasPassword ? t('remote.passwordChange') : t('remote.passwordSet')}
          </Button>
        </form>
      </Row>
      <Row label={t('remote.listen')} hint={loopback ? t('remote.listenHint', config.port) : undefined}>
        <select
          className={s.select}
          value={loopback ? '127.0.0.1' : config.bind === '0.0.0.0' ? '0.0.0.0' : config.bind}
          onChange={(e) => void configureRemote({ bind: e.target.value })}
        >
          <option value="127.0.0.1">{t('remote.listenLoopback')}</option>
          <option value="0.0.0.0">{t('remote.listenAll')}</option>
          {!loopback && config.bind !== '0.0.0.0' && <option value={config.bind}>{config.bind}</option>}
        </select>
      </Row>
      <Row label={t('remote.port')}>
        <NumberInput
          value={config.port}
          min={1024}
          max={65535}
          label={t('remote.port')}
          onChange={(v) => void configureRemote({ port: v })}
        />
      </Row>
      {platform === 'win32' && !loopback && (
        <Row label={t('remote.firewall')}>
          <Button onClick={() => void openFirewall()}>{t('remote.firewall')}</Button>
        </Row>
      )}
      {config.enabled && (
        <Row label=" ">
          <span className={cx(r.status, st.listening ? r.statusOn : r.statusOff)} role="status">
            {st.listening
              ? t('remote.listening', where)
              : t('remote.notListening', st.error ?? t('remote.needsPassword'))}
          </span>
        </Row>
      )}
      {st.fingerprint && (
        <Row label={t('remote.fingerprint')} hint={t('remote.fingerprintHint')}>
          <span className={r.mono} style={{ userSelect: 'text', maxWidth: 300 }}>
            {fingerprintGroups(st.fingerprint)}
          </span>
        </Row>
      )}
      <Row label={t('remote.clients')}>
        <div className={r.list}>
          {st.clients.length === 0 && <span className={r.empty}>{t('remote.noClients')}</span>}
          {st.clients.map((c) => (
            <div key={c.id} className={r.listRow}>
              <div className={r.listMain}>
                <div>{c.deviceName}</div>
                <div className={r.listMeta}>
                  {c.address}, {t('remote.since', relativeTime(c.since, lang))}
                </div>
              </div>
              <Button variant="subtle" onClick={() => void kickClient(c.id)}>
                {t('remote.kick')}
              </Button>
            </div>
          ))}
        </div>
      </Row>
      <Row label={t('remote.devices')}>
        <div className={r.list}>
          {st.devices.length === 0 && <span className={r.empty}>{t('remote.noDevices')}</span>}
          {st.devices.map((d) => (
            <div key={d.id} className={r.listRow}>
              <div className={r.listMain}>
                <div>{d.name}</div>
                <div className={r.listMeta}>{t('remote.lastSeen', relativeTime(d.lastSeenAt, lang))}</div>
              </div>
              <Button variant="danger" onClick={() => void revokeDevice(d.id)}>
                {t('remote.revoke')}
              </Button>
            </div>
          ))}
        </div>
      </Row>
    </>
  );
}

import { Dismiss12Regular, FolderOpen16Regular } from '@fluentui/react-icons';
import { formatBytes, type Transfer } from '@shared/files';
import { cx, IconButton } from '../../components/Button';
import { useApp, useT } from '../../state/app';
import {
  cancelTransfer,
  clearTransfers,
  errorText,
  showLocal,
  transferLabel,
  useExplorer,
} from '../../state/explorer';
import s from './Explorer.module.css';

/** The explorer's transfers: progress while they run, what happened when they end. */
export function TransferList() {
  const t = useT();
  const transfers = useExplorer((x) => x.transfers);
  if (transfers.length === 0) return null;
  const finished = transfers.some((x) => x.state !== 'running' && x.state !== 'queued');
  return (
    <div className={s.transfers} aria-label={t('explorer.transfers')}>
      <div className={s.transfersHead}>
        <span>{t('explorer.transfers')}</span>
        {finished && (
          <IconButton label={t('explorer.clear')} size="sm" onClick={() => void clearTransfers()}>
            <Dismiss12Regular />
          </IconButton>
        )}
      </div>
      {[...transfers].reverse().map((tr) => (
        <TransferRow key={tr.id} tr={tr} />
      ))}
    </div>
  );
}

function TransferRow({ tr }: { tr: Transfer }) {
  const t = useT();
  const remote = useApp((a) => a.host.remote);
  const label = transferLabel(tr);
  const active = tr.state === 'running' || tr.state === 'queued';
  const pct = tr.bytes > 0 ? Math.min(100, Math.round((tr.done / tr.bytes) * 100)) : active ? 0 : 100;
  const title =
    tr.state === 'done'
      ? tr.failures.length
        ? t('explorer.tPartial', label, tr.failures.length)
        : t('explorer.tDone', label)
      : tr.state === 'failed'
        ? t('explorer.tFailed', label, errorText(tr.error ?? ''))
        : tr.state === 'cancelled'
          ? tr.error
            ? errorText(tr.error)
            : t('explorer.tCancelled', label)
          : t(
              tr.kind === 'download' ? 'explorer.tDownload' : remote ? 'explorer.tUpload' : 'explorer.tCopy',
              label,
            );
  const sub = active
    ? t('explorer.progress', formatBytes(tr.done), formatBytes(tr.bytes), tr.filesDone, tr.files)
    : tr.failures.length
      ? tr.failures
          .slice(0, 3)
          .map((f) => `${f.name}: ${errorText(f.error)}`)
          .join(' · ')
      : tr.dest;
  return (
    <div className={s.transfer} title={tr.dest}>
      <span
        className={cx(s.transferName, (tr.state === 'failed' || tr.failures.length > 0) && s.transferFailed)}
      >
        {title}
      </span>
      <span className={s.transferActions}>
        {active && (
          <IconButton label={t('explorer.cancel')} size="sm" onClick={() => cancelTransfer(tr.id)}>
            <Dismiss12Regular />
          </IconButton>
        )}
        {/* Downloads are on this computer: its file manager shows them. */}
        {tr.state === 'done' && tr.kind === 'download' && tr.result && (
          <IconButton label={t('explorer.reveal')} size="sm" onClick={() => showLocal(tr.result!)}>
            <FolderOpen16Regular />
          </IconButton>
        )}
      </span>
      {active && (
        <div className={s.bar} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <div className={s.barFill} style={{ width: `${pct}%` }} />
        </div>
      )}
      <span className={s.transferSub}>{sub}</span>
    </div>
  );
}

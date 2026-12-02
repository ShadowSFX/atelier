import { useEffect, useRef, useState } from 'react';
import { Button, cx } from '../../components/Button';
import ui from '../../components/ui.module.css';
import { useApp, useT } from '../../state/app';
import { answerConflict, useExplorer, type ConflictAsk } from '../../state/explorer';
import s from './Explorer.module.css';

/** A name already taken where a transfer goes: replace (a folder merges), skip, or keep both. */
export function ConflictDialog() {
  const ask = useExplorer((x) => x.conflict);
  return ask ? <Ask key={`${ask.plan.planId}:${ask.index}`} ask={ask} /> : null;
}

function Ask({ ask }: { ask: ConflictAsk }) {
  const t = useT();
  const host = useApp((a) => a.host);
  const [all, setAll] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  const item = ask.plan.items[ask.index]!;
  // Where it is taken: this computer's Downloads folder, or the host's folder.
  const where = ask.plan.kind === 'download' ? ask.plan.dest : `${host.name}: ${ask.plan.dest}`;

  useEffect(() => {
    requestAnimationFrame(() => keep.current?.focus());
  }, []);

  return (
    <div
      className={ui.scrim}
      onPointerDown={(e) => e.target === e.currentTarget && answerConflict(null)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          answerConflict(null);
        }
      }}
    >
      <div className={ui.dialog} role="alertdialog" aria-modal="true" aria-labelledby="conflict-title">
        <div className={ui.dialogBody}>
          <h2 id="conflict-title" className={ui.dialogTitle}>
            {t('explorer.conflictTitle', item.name)}
          </h2>
          <p className={ui.dialogText}>{t('explorer.conflictBody', where)}</p>
          {item.dir && <p className={ui.dialogText}>{t('explorer.conflictFolder')}</p>}
          {ask.remaining > 0 && (
            <label className={s.applyAll}>
              <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
              {t('explorer.applyAll', ask.remaining)}
            </label>
          )}
        </div>
        <div className={cx(ui.dialogFooter, s.choices)}>
          <Button onClick={() => answerConflict(null)}>{t('common.cancel')}</Button>
          <Button onClick={() => answerConflict({ choice: 'skip', all })}>{t('explorer.skip')}</Button>
          <Button variant="danger" onClick={() => answerConflict({ choice: 'replace', all })}>
            {t('explorer.replace')}
          </Button>
          <Button ref={keep} variant="primary" onClick={() => answerConflict({ choice: 'keep-both', all })}>
            {t('explorer.keepBoth')}
          </Button>
        </div>
      </div>
    </div>
  );
}

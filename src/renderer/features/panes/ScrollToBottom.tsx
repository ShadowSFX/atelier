import { ArrowDown16Regular } from '@fluentui/react-icons';
import { useSyncExternalStore } from 'react';
import { IconButton } from '../../components/Button';
import { useT } from '../../state/app';
import type { TerminalController } from '../../terminal/TerminalController';
import s from './PaneGrid.module.css';

/** Bottom-right corner of a terminal scrolled back through its history: one click back to the last line. */
export function ScrollToBottom({ c }: { c: TerminalController }) {
  const t = useT();
  const atBottom = useSyncExternalStore(
    (l) => c.subscribe(l),
    () => c.atBottom,
  );
  if (atBottom) return null;
  return (
    <IconButton
      label={t('term.toBottom')}
      className={s.toBottom}
      // The terminal keeps its selection and focus until the click lands.
      onPointerDown={(e) => e.preventDefault()}
      onClick={() => c.scrollToBottom()}
    >
      <ArrowDown16Regular />
    </IconButton>
  );
}

import '@fontsource-variable/inter/index.css';
import '@xterm/xterm/css/xterm.css';
import './styles/tokens.css';
import './styles/base.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { loadApp } from './state/app';
import { initNotifications } from './state/notifications';
import { initRuntimeEvents } from './state/runtime';
import { loadLibrary, openLibrary } from './state/library';
import { loadRemote } from './state/remote';
import { addProject, loadWorkspace, selectTerminal, useWorkspace } from './state/workspace';
import { api } from './lib/api';
import { initTerminalEvents } from './terminal/registry';

async function boot(): Promise<void> {
  initRuntimeEvents();
  initTerminalEvents();
  initNotifications();
  await loadApp();
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  await loadLibrary();
  await loadWorkspace();
  void loadRemote();
  // Back from another computer for one of this computer's notifications: show its terminal.
  const activation = await api.invoke('app:take-activation').catch(() => null);
  if (activation) selectTerminal(activation);
  // The folder Atelier was started with (atelier <dir>, Open with).
  const startDir = await api.invoke('app:take-open').catch(() => null);
  if (startDir) void addProject(startDir);
  // Nothing open: start on the library.
  if (useWorkspace.getState().projects.length === 0) openLibrary();
}

void boot();

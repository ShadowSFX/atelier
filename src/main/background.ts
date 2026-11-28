import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { app, Menu, nativeImage, Tray } from 'electron';
import { translate, type Lang } from '@shared/i18n';
import { log } from './log';

/** Started by the login item: no window until the user opens it from the tray. */
export const BACKGROUND_ARG = '--background';

/**
 * What starts Atelier at sign-in: Windows' login item (the portable exe, not the copy unpacked to %TEMP%), a desktop
 * autostart entry on Linux. Development builds and throwaway profiles never register one.
 */
export function applyLoginItem(enabled: boolean): void {
  if (!app.isPackaged || process.env.ATELIER_USER_DATA) return;
  try {
    if (process.platform === 'win32') {
      const path = process.env.PORTABLE_EXECUTABLE_FILE ?? process.execPath;
      app.setLoginItemSettings({ openAtLogin: enabled, path, args: [BACKGROUND_ARG] });
    } else if (process.platform === 'linux') {
      const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'autostart');
      const file = join(dir, 'atelier.desktop');
      if (!enabled) return void rmSync(file, { force: true });
      const exe = process.env.APPIMAGE ?? process.execPath;
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        file,
        [
          '[Desktop Entry]',
          'Type=Application',
          'Name=Atelier',
          `Exec="${exe}" ${BACKGROUND_ARG}`,
          'X-GNOME-Autostart-enabled=true',
          '',
        ].join('\n'),
      );
    }
  } catch (err) {
    log.warn('login item', err);
  }
}

/** The tray icon while Atelier runs in the background. */
export class BackgroundTray {
  private tray: Tray | null = null;

  constructor(
    private readonly icon: string,
    private readonly lang: () => Lang,
    private readonly open: () => void,
    private readonly quit: () => void,
  ) {}

  show(): void {
    if (this.tray) return this.refresh();
    try {
      this.tray = new Tray(nativeImage.createFromPath(this.icon));
    } catch (err) {
      log.warn('tray', err);
      return;
    }
    this.tray.on('click', () => this.open());
    this.tray.on('double-click', () => this.open());
    this.refresh();
  }

  refresh(): void {
    if (!this.tray) return;
    const l = this.lang();
    this.tray.setToolTip(translate(l, 'tray.tooltip'));
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: translate(l, 'tray.open'), click: () => this.open() },
        { type: 'separator' },
        { label: translate(l, 'tray.quit'), click: () => this.quit() },
      ]),
    );
  }

  hide(): void {
    this.tray?.destroy();
    this.tray = null;
  }
}

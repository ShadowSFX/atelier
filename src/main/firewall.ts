import { spawn } from 'node:child_process';
import { log } from './log';

/** PowerShell's -EncodedCommand: the script as base64 UTF-16LE (no quoting to get wrong). */
const encoded = (script: string) => Buffer.from(script, 'utf16le').toString('base64');

/**
 * Windows Defender Firewall: an inbound rule for remote access's TCP port (whatever exe listens: the portable copy
 * runs from a new folder at every launch, so a rule by program would be asked again each time). Adding it needs
 * elevation: Windows asks the user once (UAC). False when it wasn't added (declined, or not Windows).
 */
export function openFirewall(port: number): Promise<boolean> {
  if (process.platform !== 'win32' || !Number.isInteger(port) || port < 1 || port > 65535)
    return Promise.resolve(false);
  const rule = 'Atelier remote access';
  const elevated = [
    `netsh advfirewall firewall delete rule name="${rule}" | Out-Null`,
    `netsh advfirewall firewall add rule name="${rule}" dir=in action=allow protocol=TCP localport=${port} profile=private,domain`,
    'exit $LASTEXITCODE',
  ].join('\n');
  const outer = [
    `$p = Start-Process powershell -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-EncodedCommand','${encoded(elevated)}'`,
    'exit $p.ExitCode',
  ].join('\n');
  return new Promise((resolve) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(outer)],
      {
        windowsHide: true,
        stdio: 'ignore',
      },
    );
    child.on('error', (err) => {
      log.warn('firewall rule', err);
      resolve(false);
    });
    // Declining the elevation prompt makes Start-Process throw: a non-zero exit.
    child.on('exit', (code) => resolve(code === 0));
  });
}

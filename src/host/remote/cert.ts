import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { generate } from 'selfsigned';

export interface HostCert {
  cert: string;
  key: string;
  /** SHA-256, colon-separated (what clients pin). */
  fingerprint: string;
}

/**
 * The host's TLS certificate: self-signed, made once (EC P-256, ten years) and kept in the remote-access folder.
 * Clients pin its fingerprint the first time they connect (and are shown it to compare), like SSH.
 */
export async function ensureCert(dir: string): Promise<HostCert> {
  const certFile = join(dir, 'cert.pem');
  const keyFile = join(dir, 'key.pem');
  if (existsSync(certFile) && existsSync(keyFile)) {
    const cert = readFileSync(certFile, 'utf8');
    try {
      return {
        cert,
        key: readFileSync(keyFile, 'utf8'),
        fingerprint: new X509Certificate(cert).fingerprint256,
      };
    } catch {
      /* unreadable: make a new one */
    }
  }
  mkdirSync(dir, { recursive: true });
  const notAfter = new Date();
  notAfter.setFullYear(notAfter.getFullYear() + 10);
  const pems = await generate([{ name: 'commonName', value: `Atelier ${hostname()}` }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notAfterDate: notAfter,
  });
  writeFileSync(keyFile, pems.private, { mode: 0o600 });
  writeFileSync(certFile, pems.cert);
  return { cert: pems.cert, key: pems.private, fingerprint: new X509Certificate(pems.cert).fingerprint256 };
}

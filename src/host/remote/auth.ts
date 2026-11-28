import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { MIN_PASSWORD } from '@shared/remote';

/** scrypt parameters (OWASP's minimum for scrypt: N=2^17 is better but takes ~0.3 s; 2^15 ≈ 40 ms). */
const N = 1 << 15;
const R = 8;
const P = 1;
const KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;

export interface PasswordHash {
  salt: string;
  hash: string;
  n: number;
  r: number;
  p: number;
}

export interface AuthState {
  password: PasswordHash | null;
  /** Bumped when the password changes: device tokens from before stop working. */
  epoch: number;
}

export interface Device {
  id: string;
  name: string;
  /** SHA-256 of the token (the token itself is only ever with the device). */
  tokenHash: string;
  epoch: number;
  createdAt: number;
  lastSeenAt: number;
}

export function validPassword(pw: unknown): pw is string {
  return typeof pw === 'string' && [...pw].length >= MIN_PASSWORD && pw.length <= 1024;
}

export function hashPassword(password: string): PasswordHash {
  const salt = randomBytes(16);
  const hash = scryptSync(password.normalize('NFC'), salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return { salt: salt.toString('base64'), hash: hash.toString('base64'), n: N, r: R, p: P };
}

export function verifyPassword(password: string, stored: PasswordHash): boolean {
  if (typeof password !== 'string' || password.length > 1024) return false;
  const expected = Buffer.from(stored.hash, 'base64');
  const got = scryptSync(password.normalize('NFC'), Buffer.from(stored.salt, 'base64'), expected.length, {
    N: stored.n,
    r: stored.r,
    p: stored.p,
    maxmem: MAXMEM,
  });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function newDevice(name: string, epoch: number, now: number): { device: Device; token: string } {
  const token = randomBytes(32).toString('base64url');
  const clean =
    name
      .replace(/[\p{Cc}]/gu, '')
      .trim()
      .slice(0, 60) || 'Atelier';
  return {
    token,
    device: {
      id: randomBytes(9).toString('base64url'),
      name: clean,
      tokenHash: sha256(token),
      epoch,
      createdAt: now,
      lastSeenAt: now,
    },
  };
}

/** The device whose token this is, if it is still valid (not revoked, issued since the last password change). */
export function checkDevice(
  devices: readonly Device[],
  id: unknown,
  token: unknown,
  epoch: number,
): Device | null {
  if (typeof id !== 'string' || typeof token !== 'string' || token.length > 200) return null;
  const d = devices.find((x) => x.id === id);
  if (!d || d.epoch !== epoch) return null;
  const a = Buffer.from(d.tokenHash, 'hex');
  const b = Buffer.from(sha256(token), 'hex');
  return a.length === b.length && timingSafeEqual(a, b) ? d : null;
}

/**
 * Failed sign-ins slow everyone down: after a few, each attempt waits longer (doubling), up to a lock of a quarter
 * of an hour. Counted globally, not by address: behind a tunnel (tailscale serve) every client comes from 127.0.0.1,
 * and an attacker can change addresses anyway.
 */
export class AttemptLimiter {
  private failures: number[] = [];
  private blockedUntil = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly free = 5,
    private readonly windowMs = 15 * 60_000,
    private readonly maxBlockMs = 15 * 60_000,
  ) {}

  /** How long until a sign-in may be tried (0: now). */
  wait(): number {
    return Math.max(0, this.blockedUntil - this.now());
  }

  failed(): void {
    const t = this.now();
    this.failures = this.failures.filter((x) => t - x < this.windowMs);
    this.failures.push(t);
    const extra = this.failures.length - this.free;
    if (extra > 0) this.blockedUntil = t + Math.min(this.maxBlockMs, 1000 * 2 ** (extra - 1));
  }

  succeeded(): void {
    this.failures = [];
    this.blockedUntil = 0;
  }
}

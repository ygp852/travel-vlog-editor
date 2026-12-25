import crypto from 'node:crypto';

export function maskSecret(secret: string | undefined | null): string {
  if (!secret) return '';
  const s = secret.trim();
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const raw of secrets) {
    const s = raw.trim();
    if (s.length >= 6) {
      out = out.split(s).join(maskSecret(s));
    }
  }
  return out;
}

export function hashPasscode(passcode: string, salt?: string): string {
  const actualSalt = salt ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passcode, actualSalt, 32).toString('hex');
  return `${actualSalt}:${derived}`;
}

export function verifyPasscode(passcode: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const actual = crypto.scryptSync(passcode, salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

interface LockState {
  failures: number;
  lockedUntil: number;
}

export class LanAuthGuard {
  private readonly locks = new Map<string, LockState>();
  private readonly sessions = new Map<string, number>();
  private readonly sessionTtlMs = 24 * 60 * 60 * 1000;
  private readonly maxFailures = 5;
  private readonly lockDurationMs = 5 * 60 * 1000;

  checkLocked(clientKey: string): { locked: boolean; retryAfterSec: number } {
    const st = this.locks.get(clientKey);
    if (!st) return { locked: false, retryAfterSec: 0 };
    const now = Date.now();
    if (st.lockedUntil > now) {
      return { locked: true, retryAfterSec: Math.ceil((st.lockedUntil - now) / 1000) };
    }
    if (st.lockedUntil > 0 && st.lockedUntil <= now) {
      this.locks.delete(clientKey);
    }
    return { locked: false, retryAfterSec: 0 };
  }

  recordFailure(clientKey: string): { locked: boolean; remaining: number; retryAfterSec: number } {
    const now = Date.now();
    const st = this.locks.get(clientKey) ?? { failures: 0, lockedUntil: 0 };
    if (st.lockedUntil > now) {
      return { locked: true, remaining: 0, retryAfterSec: Math.ceil((st.lockedUntil - now) / 1000) };
    }
    st.failures += 1;
    if (st.failures >= this.maxFailures) {
      st.lockedUntil = now + this.lockDurationMs;
      this.locks.set(clientKey, st);
      return { locked: true, remaining: 0, retryAfterSec: Math.ceil(this.lockDurationMs / 1000) };
    }
    this.locks.set(clientKey, st);
    return { locked: false, remaining: this.maxFailures - st.failures, retryAfterSec: 0 };
  }

  clearFailures(clientKey: string): void {
    this.locks.delete(clientKey);
  }

  createSession(): string {
    const token = crypto.randomBytes(24).toString('hex');
    this.sessions.set(token, Date.now() + this.sessionTtlMs);
    return token;
  }

  verifySession(token: string | undefined): boolean {
    if (!token) return false;
    const exp = this.sessions.get(token);
    if (!exp) return false;
    if (exp < Date.now()) {
      this.sessions.delete(token);
      return false;
    }
    return true;
  }

  revokeAll(): void {
    this.sessions.clear();
  }
}

export function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

// Brute-force protection for sign-in, beyond the plain per-IP limit (ADR 0013).
//
// - Lockout is per (email, IP): 5 failures within 15 minutes block that email *from that
//   IP* for 15 minutes. Keyed on the pair, not the email alone, so a stranger cannot lock a
//   real user out just by typing wrong passwords for their address.
// - Across all IPs, 50 failures per email per hour slow every further attempt for that
//   email by 1 second instead of blocking it. That makes guessing from many IPs (a botnet)
//   slow without letting anyone lock the account.
import { emailKey, rateLimitIp } from './client-key.ts';
import { HOUR, MINUTE, withStore } from './rate-limit.ts';
import type { RateLimitStore } from './store.ts';

export const LOCKOUT_FAILURES = 5;
export const LOCKOUT_WINDOW_MS = 15 * MINUTE;
export const LOCKOUT_DURATION_MS = 15 * MINUTE;
export const SLOWDOWN_FAILURES = 50;
export const SLOWDOWN_WINDOW_MS = HOUR;
export const SLOWDOWN_DELAY_MS = 1000;

export type LoginCheck = { allowed: true } | { allowed: false; resetInMs: number };

export interface LoginGuard {
  /** Before checking the password. Locked out → don't even check it. */
  check(email: string, ip: string): Promise<LoginCheck>;
  /** After a wrong password. Returns true if this failure triggered a lockout. */
  recordFailure(email: string, ip: string): Promise<boolean>;
  /** After a correct password: earlier failures from this IP no longer count. */
  recordSuccess(email: string, ip: string): Promise<void>;
}

export function createLoginGuard(
  store: RateLimitStore,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): LoginGuard {
  const keys = (email: string, ip: string) => {
    const account = emailKey(email);
    const pair = `${account}:${rateLimitIp(ip)}`;
    return {
      failures: `login-fail:${pair}`,
      lock: `login-lock:${pair}`,
      accountFailures: `login-fail-account:${account}`,
    };
  };

  return {
    async check(email, ip) {
      const k = keys(email, ip);
      const [lock, account] = await withStore(() =>
        Promise.all([store.peek(k.lock), store.peek(k.accountFailures)]),
      );
      if (lock.count > 0) return { allowed: false, resetInMs: lock.resetInMs };
      if (account.count >= SLOWDOWN_FAILURES) await sleep(SLOWDOWN_DELAY_MS);
      return { allowed: true };
    },

    async recordFailure(email, ip) {
      const k = keys(email, ip);
      const [failures] = await withStore(() =>
        Promise.all([
          store.hit(k.failures, LOCKOUT_WINDOW_MS),
          store.hit(k.accountFailures, SLOWDOWN_WINDOW_MS),
        ]),
      );
      if (failures.count < LOCKOUT_FAILURES) return false;
      // A separate lock key, so the block lasts a full 15 minutes from now rather than
      // whatever was left of the failure window.
      await withStore(() => store.hit(k.lock, LOCKOUT_DURATION_MS));
      await withStore(() => store.reset(k.failures));
      return true;
    },

    async recordSuccess(email, ip) {
      await withStore(() => store.reset(keys(email, ip).failures));
    },
  };
}

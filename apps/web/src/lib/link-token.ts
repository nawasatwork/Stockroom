// Tokens from emailed links (verify email, reset password, accept invite) arrive in the
// URL fragment, "#token=...": browsers never send the fragment to a server (ADR 0014).
import { useEffect, useState } from 'react';

/** The token in a fragment like "#token=abc", or undefined. */
export function tokenFromHash(hash: string): string | undefined {
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('token');
  return token !== null && /^[A-Za-z0-9_-]{20,200}$/.test(token) ? token : undefined;
}

/**
 * Reads the token once, then removes it from the address bar and the history entry, so
 * it isn't left behind in browser history or shown over someone's shoulder.
 */
export function useLinkToken(): string | undefined {
  const [token] = useState(() => tokenFromHash(window.location.hash));
  useEffect(() => {
    if (window.location.hash !== '') {
      window.history.replaceState(window.history.state, '', window.location.pathname);
    }
  }, []);
  return token;
}

/**
 * An invite link opened while signed out has to survive signing up and verifying, which
 * can happen in another tab (the verification email's link). So it waits in
 * localStorage until it is used, and is removed then.
 */
const PENDING_INVITE_KEY = 'stockroom:pendingInvite';

export const pendingInvite = {
  get: (): string | undefined => localStorage.getItem(PENDING_INVITE_KEY) ?? undefined,
  set: (token: string): void => {
    localStorage.setItem(PENDING_INVITE_KEY, token);
  },
  clear: (): void => {
    localStorage.removeItem(PENDING_INVITE_KEY);
  },
};

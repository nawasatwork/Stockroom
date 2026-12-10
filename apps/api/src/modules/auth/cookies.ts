// Names of the two sign-in cookies (ADR 0009). Defined now because the CSRF check needs
// to know them; the auth module that sets them comes next.
//
// __Host- prefix: the browser refuses the cookie unless it is Secure, has Path=/ and has
// no Domain, so only this exact host can set it. __Secure- only requires Secure; the
// refresh cookie needs it because it is scoped to Path=/api/auth.
export const ACCESS_COOKIE = '__Host-access';
export const REFRESH_COOKIE = '__Secure-refresh';

const AUTH_COOKIES: ReadonlySet<string> = new Set([ACCESS_COOKIE, REFRESH_COOKIE]);

/**
 * True if a `Cookie` request header contains one of our sign-in cookies.
 * Only the names are looked at; values are never read here.
 */
export function hasAuthCookie(cookieHeader: string | undefined): boolean {
  if (cookieHeader === undefined) return false;
  return cookieHeader.split(';').some((pair) => {
    const name = pair.split('=', 1)[0]?.trim() ?? '';
    return AUTH_COOKIES.has(name);
  });
}

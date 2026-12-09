/**
 * "/api/x?token=abc" → "/api/x".
 *
 * Query strings can carry secrets (a password-reset token, an API key someone pasted in a
 * URL). Anything we echo back or write to logs uses the path only.
 */
export function withoutQuery(url: string): string {
  return url.split('?', 1)[0] ?? '';
}

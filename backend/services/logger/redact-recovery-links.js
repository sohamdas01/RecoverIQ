/**
 * Log-only redaction of customer recovery links.
 *
 * A recovery link (`<frontend>/recover/<JWT>`) is a bearer credential: whoever has it can open the
 * customer's payment page. It must never reach stdout / log aggregation. This removes it from a value
 * that is about to be written to a log, at any depth:
 *  - keys that carry the link or its token (linkToken, recoveryUrl, ...) are replaced with a marker
 *  - any string containing a /recover/<token> path keeps the path but loses the token
 *  - any string containing a JWT loses the JWT
 * Everything else (tool name, status, ids, delivery outcome, ...) is kept as it is.
 *
 * Returns a copy; the input is never modified, so the value returned to the application and the
 * value stored in the database are unaffected.
 */

const LINK_KEY_PATTERN = /^(linkToken|recoveryUrl|recoveryLink|recoveryToken|recoveryLinkToken)$/i;
// /recover/<token>  (frontend page or /api/recover/<token> route); the token is everything up to the
// next separator. Query strings and fragments after it are dropped with it.
const RECOVER_PATH_PATTERN = /(\/recover\/)[^\s"'<>]+/gi;
// Three base64url segments starting with a JSON header ("eyJ" = '{"').
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;

export const REDACTED_LINK = '[REDACTED_RECOVERY_LINK]';
export const REDACTED_TOKEN = '[REDACTED_TOKEN]';

export function redactRecoveryLinkText(text) {
  if (typeof text !== 'string') return text;
  return text.replace(RECOVER_PATH_PATTERN, `$1${REDACTED_TOKEN}`).replace(JWT_PATTERN, REDACTED_TOKEN);
}

export function redactRecoveryLinks(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactRecoveryLinkText(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) return value.map((item) => redactRecoveryLinks(item, seen));

  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = LINK_KEY_PATTERN.test(key) && inner !== null && inner !== undefined
      ? REDACTED_LINK
      : redactRecoveryLinks(inner, seen);
  }
  return out;
}

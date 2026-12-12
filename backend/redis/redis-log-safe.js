/**
 * Log-safe descriptions of the Redis connection.
 *
 * REDIS_URL can carry credentials (redis://:password@redis:6379, redis://user:password@host/0), so it
 * is never logged as-is. Logs show only scheme://host:port[/db]; user info and query strings are
 * dropped, and error text is scrubbed of any connection string or password before it is printed.
 */

const REDACTED = '[REDACTED]';
// Shortest password value that is scrubbed from free text (shorter values would mangle the message).
const MIN_SCRUB_LENGTH = 4;

function parse(url) {
  try {
    return new URL(String(url));
  } catch {
    return null;
  }
}

/** "redis://host:port[/db]" for logs: never user info, password or query string. */
export function describeRedisTarget(url) {
  const parsed = parse(url);
  if (!parsed || !parsed.hostname) return '[unparseable REDIS_URL]';
  const port = parsed.port || '6379';
  const db = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
  return `${parsed.protocol}//${parsed.hostname}:${port}${db}`;
}

/** Removes connection-string user info and the URL's password (raw and decoded) from free text. */
export function redactRedisSecrets(text, url) {
  let out = String(text ?? '');
  out = out.replace(/(rediss?:\/\/)[^\s@/]*@/gi, `$1${REDACTED}@`);

  const parsed = parse(url);
  if (parsed && parsed.password) {
    const secrets = new Set([parsed.password]);
    try {
      secrets.add(decodeURIComponent(parsed.password));
    } catch {
      // malformed percent-encoding: the raw form is still scrubbed
    }
    for (const secret of secrets) {
      if (secret.length >= MIN_SCRUB_LENGTH) out = out.split(secret).join(REDACTED);
    }
  }
  return out;
}

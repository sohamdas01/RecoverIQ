/**
 * Idempotency keys for user-initiated simulator operations (backend: Idempotency-Key header,
 * durable per merchant in PostgreSQL; a batch derives `<key>:<index>` per item).
 *
 * One logical operation = one key:
 *  - a network retry, a 5xx retry, or a retry after a page reload of the SAME request (same payload)
 *    reuses the key, so the backend answers with the first result instead of creating a second event;
 *  - a new simulation (after the previous one finished, or with a different payload) gets a fresh key;
 *  - a completed operation's key is cleared, and only by the operation that owns it.
 *
 * Pending operations live in sessionStorage (per browser tab, survives a reload, gone when the tab
 * closes), namespaced by merchant + user + operation, and are cleared on sign-out, so different
 * users, merchants or sessions never share a key. Framework-free so it can be unit tested in Node.
 */

export const OPERATIONS = Object.freeze({
  SIMULATE_PURCHASE: 'simulate_purchase',
  SIMULATE_BATCH: 'simulate_batch',
});

const KEY_PREFIX = { [OPERATIONS.SIMULATE_PURCHASE]: 'sim', [OPERATIONS.SIMULATE_BATCH]: 'batch' };
const STORAGE_PREFIX = 'recoveriq:idem:v1:';
const DEFAULT_TTL_MS = 60 * 60 * 1000; // an unresolved operation older than this is not resumed
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export const KEY_REUSED_MESSAGE =
  'This simulation had already been sent with different details, so it was not sent again. Press send to start it as a new simulation.';

/** Deterministic JSON (sorted keys) of a request payload. */
export function fingerprint(payload) {
  const norm = (v) => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      return Object.keys(v).sort().reduce((acc, k) => {
        if (v[k] !== undefined) acc[k] = norm(v[k]);
        return acc;
      }, {});
    }
    return v;
  };
  return JSON.stringify(norm(payload ?? null));
}

function defaultUuid() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A Storage-like object kept in memory (used when sessionStorage is unavailable). */
export function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    key: (i) => Array.from(m.keys())[i] ?? null,
    get length() { return m.size; },
  };
}

/** Scope string for a signed-in user: keys are never shared across merchants or users. */
export function scopeFor(user) {
  const merchant = user?.merchant?.id || 'no-merchant';
  const id = user?.id || 'anonymous';
  return `${merchant}:${id}`;
}

export function createIdempotencyStore({ storage, now = () => Date.now(), uuid = defaultUuid, ttlMs = DEFAULT_TTL_MS } = {}) {
  const fallback = memoryStorage();
  const safe = (fn) => {
    try {
      return fn(storage || fallback);
    } catch {
      return fn(fallback); // storage blocked or full: keep working in memory
    }
  };
  const slot = (scope, operation) => `${STORAGE_PREFIX}${scope}:${operation}`;
  const read = (scope, operation) => safe((s) => {
    const raw = s.getItem(slot(scope, operation));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  });

  return {
    /**
     * The key for this operation: the pending one if it is the same request (same payload, not
     * expired), otherwise a fresh one, which replaces any unrelated pending record.
     */
    begin({ scope, operation, payload }) {
      const fp = fingerprint(payload);
      const existing = read(scope, operation);
      if (existing?.key && existing.fingerprint === fp && now() - existing.createdAt < ttlMs) {
        return { key: existing.key, fingerprint: fp, reused: true, createdAt: existing.createdAt };
      }
      const record = { key: `${KEY_PREFIX[operation] || 'op'}-${uuid()}`, fingerprint: fp, createdAt: now() };
      safe((s) => s.setItem(slot(scope, operation), JSON.stringify(record)));
      return { key: record.key, fingerprint: fp, reused: false, createdAt: record.createdAt };
    },

    /** Clears the pending record, but only if it still belongs to `key` (never a newer operation's). */
    complete({ scope, operation, key }) {
      const existing = read(scope, operation);
      if (existing?.key === key) safe((s) => s.removeItem(slot(scope, operation)));
    },

    /** The unresolved operation for a scope, if any (e.g. to tell the user it can be resumed). */
    pending({ scope, operation }) {
      const existing = read(scope, operation);
      return existing && now() - existing.createdAt < ttlMs ? existing : null;
    },

    /** Forget every pending operation (sign-out). */
    clearAll() {
      safe((s) => {
        const keys = [];
        for (let i = 0; i < s.length; i += 1) {
          const k = s.key(i);
          if (k && k.startsWith(STORAGE_PREFIX)) keys.push(k);
        }
        keys.forEach((k) => s.removeItem(k));
      });
    },
  };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs one idempotent operation.
 *
 * `send(key)` performs the HTTP request with the Idempotency-Key header and resolves to
 * `{ ok, status, body }` (it may throw on a network failure). Concurrent calls for the same scope,
 * operation and payload share one request (rapid double clicks send once).
 *
 * Result handling:
 *  - 2xx                          -> key cleared; resolves to the response body
 *  - 409 IDEMPOTENCY_KEY_REUSED   -> key discarded (the next send gets a fresh one); resolves to an error
 *  - other 4xx                    -> definitive rejection, key cleared; resolves to an error
 *  - network error / 408, 429, 5xx -> retried with the SAME key; if still failing the key is kept so a
 *                                    later retry (or a retry after reloading the page) is safe; throws
 */
export function createOperationRunner({ store, sleep = defaultSleep, maxRetries = 2, retryDelayMs = 400 } = {}) {
  const inflight = new Map();

  return async function runOperation({ scope, operation, payload, send }) {
    const flightKey = `${scope}|${operation}|${fingerprint(payload)}`;
    if (inflight.has(flightKey)) return inflight.get(flightKey);

    const promise = (async () => {
      const { key, reused } = store.begin({ scope, operation, payload });
      let lastError = null;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (attempt > 0) await sleep(retryDelayMs * 2 ** (attempt - 1));
        let res;
        try {
          res = await send(key);
        } catch (err) {
          if (err?.name === 'AuthError') throw err; // session ended: keep the key, nothing to retry now
          lastError = err;
          continue;
        }
        if (res.ok) {
          store.complete({ scope, operation, key });
          return { ...(res.body || {}), idempotencyKey: key, resumed: reused };
        }
        if (res.status === 409 && res.body?.code === 'IDEMPOTENCY_KEY_REUSED') {
          store.complete({ scope, operation, key });
          return { success: false, code: 'IDEMPOTENCY_KEY_REUSED', error: KEY_REUSED_MESSAGE, idempotencyKey: key };
        }
        if (RETRYABLE_STATUSES.has(res.status)) {
          lastError = new Error(res.body?.message || `Server error ${res.status}`);
          continue;
        }
        store.complete({ scope, operation, key });
        return {
          success: false,
          code: res.body?.code,
          error: res.body?.message || res.body?.error?.message || res.body?.error || `Request failed (${res.status})`,
          idempotencyKey: key,
        };
      }
      const err = new Error(
        `${lastError?.message || 'Network error'}. The request may or may not have reached the server; sending the same simulation again is safe and will not create a duplicate.`
      );
      err.retryable = true;
      err.idempotencyKey = key;
      throw err;
    })();

    inflight.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      inflight.delete(flightKey);
    }
  };
}

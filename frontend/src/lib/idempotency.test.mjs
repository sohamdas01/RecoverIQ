import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KEY_REUSED_MESSAGE,
  OPERATIONS,
  createIdempotencyStore,
  createOperationRunner,
  fingerprint,
  memoryStorage,
  scopeFor,
} from './idempotency.js';

const SIM = OPERATIONS.SIMULATE_PURCHASE;
const BATCH = OPERATIONS.SIMULATE_BATCH;
const userA = { id: 'user_a', merchant: { id: 'merchant_1' } };
const scope = scopeFor(userA);
const payload = { customerName: 'Priya', customerEmail: 'priya@example.com', amount: 4999, paymentMethod: 'card', failureReason: 'card_expired', attemptCount: 1 };
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/; // what the backend accepts

const ok = (body = { success: true, data: { transactionId: 'tx_1', status: 'queued' } }) => ({ ok: true, status: 200, body });
const status = (code, body = {}) => ({ ok: false, status: code, body });
const networkError = () => { throw new TypeError('fetch failed'); };

function setup({ storage = memoryStorage(), now } = {}) {
  const store = createIdempotencyStore({ storage, ...(now ? { now } : {}) });
  const run = createOperationRunner({ store, sleep: async () => {}, maxRetries: 2 });
  return { storage, store, run };
}

/** A fake transport: replays `responses` in order and records the key of every call. */
function transport(responses) {
  const keys = [];
  const send = async (key) => {
    keys.push(key);
    const next = responses.shift();
    return typeof next === 'function' ? next() : next;
  };
  return { keys, send };
}

test('network retry reuses the same key, then the completed operation is cleared', async () => {
  const { store, run } = setup();
  const t = transport([networkError, () => status(503), ok()]);
  const res = await run({ scope, operation: SIM, payload, send: t.send });
  assert.equal(res.success, true);
  assert.equal(t.keys.length, 3);
  assert.equal(new Set(t.keys).size, 1, 'every retry carried the same Idempotency-Key');
  assert.match(t.keys[0], KEY_PATTERN);
  assert.ok(t.keys[0].startsWith('sim-'));
  assert.equal(store.pending({ scope, operation: SIM }), null, 'completed key cleared');
});

test('a new intentional simulation (after the previous one finished) gets a fresh key', async () => {
  const { run } = setup();
  const t = transport([ok(), ok()]);
  await run({ scope, operation: SIM, payload, send: t.send });
  await run({ scope, operation: SIM, payload, send: t.send }); // same details, sent again on purpose
  assert.equal(t.keys.length, 2);
  assert.notEqual(t.keys[0], t.keys[1]);
});

test('an unresolved operation is retried later with its original key (e.g. "Try again")', async () => {
  const { store, run } = setup();
  const failing = transport([networkError, networkError, networkError]);
  await assert.rejects(() => run({ scope, operation: SIM, payload, send: failing.send }), (err) => {
    assert.equal(err.retryable, true);
    assert.match(err.message, /safe/);
    return true;
  });
  assert.equal(store.pending({ scope, operation: SIM }).key, failing.keys[0], 'kept for a safe retry');
  const later = transport([ok()]);
  await run({ scope, operation: SIM, payload, send: later.send });
  assert.equal(later.keys[0], failing.keys[0]);
});

test('batch retries keep the original batch key (the backend derives <key>:<index> per item)', async () => {
  const { store, run } = setup();
  const batchPayload = { batch: 'default_scenarios' };
  const first = transport([networkError, () => status(502), () => status(504)]);
  await assert.rejects(() => run({ scope, operation: BATCH, payload: batchPayload, send: first.send }));
  assert.equal(new Set(first.keys).size, 1);
  assert.ok(first.keys[0].startsWith('batch-'));
  assert.match(`${first.keys[0]}:4`, KEY_PATTERN, 'derived per-item keys stay valid');

  const retry = transport([ok({ success: true, processedCount: 5, duplicateCount: 0 })]);
  await run({ scope, operation: BATCH, payload: batchPayload, send: retry.send });
  assert.equal(retry.keys[0], first.keys[0], 'same batch key on retry');
  assert.equal(store.pending({ scope, operation: BATCH }), null);

  const next = transport([ok()]);
  await run({ scope, operation: BATCH, payload: batchPayload, send: next.send });
  assert.notEqual(next.keys[0], first.keys[0], 'a new batch run gets a new key');
});

test('a modified payload never reuses the key of a different unresolved request', async () => {
  const { store, run } = setup();
  const failing = transport([networkError, networkError, networkError]);
  await assert.rejects(() => run({ scope, operation: SIM, payload, send: failing.send }));
  const changed = transport([ok()]);
  await run({ scope, operation: SIM, payload: { ...payload, amount: 5999 }, send: changed.send });
  assert.notEqual(changed.keys[0], failing.keys[0]);
  // Key order in the object does not matter; the values do.
  assert.equal(fingerprint({ a: 1, b: 2 }), fingerprint({ b: 2, a: 1 }));
  assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: '1' }));
  assert.equal(store.pending({ scope, operation: SIM }), null);
});

test('page reload during an unresolved request: the same operation resumes with the same key', async () => {
  const storage = memoryStorage(); // stands in for sessionStorage, which survives a reload
  const before = setup({ storage });
  let started;
  const sentBeforeReload = new Promise((resolve) => { started = resolve; });
  before.run({ scope, operation: SIM, payload, send: async (key) => { started(key); return new Promise(() => {}); } });
  const originalKey = await sentBeforeReload; // the request is in flight when the page reloads

  const after = setup({ storage }); // fresh module state, same tab storage
  assert.equal(after.store.pending({ scope, operation: SIM }).key, originalKey, 'unresolved operation is visible after reload');
  const t = transport([ok({ success: true, data: { transactionId: 'tx_1', status: 'duplicate' } })]);
  const res = await after.run({ scope, operation: SIM, payload, send: t.send });
  assert.equal(t.keys[0], originalKey);
  assert.equal(res.resumed, true);
  assert.equal(after.store.pending({ scope, operation: SIM }), null);
});

test('an expired unresolved operation is not resumed (a fresh key is used)', async () => {
  let clock = 1_000_000;
  const storage = memoryStorage();
  const { store } = setup({ storage, now: () => clock });
  const first = store.begin({ scope, operation: SIM, payload });
  clock += 2 * 60 * 60 * 1000;
  assert.notEqual(store.begin({ scope, operation: SIM, payload }).key, first.key);
});

test('HTTP 409 IDEMPOTENCY_KEY_REUSED: a clear error, the key is discarded, the next send is fresh', async () => {
  const { store, run } = setup();
  const t = transport([status(409, { success: false, code: 'IDEMPOTENCY_KEY_REUSED', message: 'This Idempotency-Key was already used for a different payment event.' })]);
  const res = await run({ scope, operation: SIM, payload, send: t.send });
  assert.equal(res.success, false);
  assert.equal(res.code, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(res.error, KEY_REUSED_MESSAGE);
  assert.equal(t.keys.length, 1, 'not retried automatically');
  assert.equal(store.pending({ scope, operation: SIM }), null);
  const again = transport([ok()]);
  await run({ scope, operation: SIM, payload, send: again.send });
  assert.notEqual(again.keys[0], t.keys[0]);
});

test('other 4xx responses are definitive: returned as errors, key cleared, no retry', async () => {
  const { store, run } = setup();
  const t = transport([status(400, { success: false, code: 'INVALID_IDEMPOTENCY_KEY', message: 'bad key' })]);
  const res = await run({ scope, operation: SIM, payload, send: t.send });
  assert.equal(res.success, false);
  assert.equal(res.error, 'bad key');
  assert.equal(t.keys.length, 1);
  assert.equal(store.pending({ scope, operation: SIM }), null);
});

test('rapid duplicate clicks send one request; an intentional new simulation afterwards still goes out', async () => {
  const { run } = setup();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const keys = [];
  const send = async (key) => { keys.push(key); await gate; return ok(); };
  const clicks = Array.from({ length: 5 }, () => run({ scope, operation: SIM, payload, send }));
  release();
  const results = await Promise.all(clicks);
  assert.equal(keys.length, 1, 'five clicks, one request');
  assert.ok(results.every((r) => r.success === true));

  const t = transport([ok()]);
  await run({ scope, operation: SIM, payload, send: t.send });
  assert.equal(t.keys.length, 1);
  assert.notEqual(t.keys[0], keys[0]);
});

test('users, merchants and sessions never share keys', async () => {
  const storage = memoryStorage();
  const { store } = setup({ storage });
  const a = store.begin({ scope: scopeFor(userA), operation: SIM, payload });
  const b = store.begin({ scope: scopeFor({ id: 'user_b', merchant: { id: 'merchant_1' } }), operation: SIM, payload });
  const c = store.begin({ scope: scopeFor({ id: 'user_a', merchant: { id: 'merchant_2' } }), operation: SIM, payload });
  assert.equal(new Set([a.key, b.key, c.key]).size, 3);
  assert.equal(store.begin({ scope: scopeFor(userA), operation: SIM, payload }).key, a.key);
  store.clearAll(); // sign-out
  assert.equal(store.pending({ scope: scopeFor(userA), operation: SIM }), null);
  assert.notEqual(store.begin({ scope: scopeFor(userA), operation: SIM, payload }).key, a.key, 'a new session starts fresh');
});

test('a session that expired mid-request keeps the key (nothing was accepted) and does not retry', async () => {
  const { store, run } = setup();
  const authError = Object.assign(new Error('Your session has expired.'), { name: 'AuthError' });
  const t = transport([() => { throw authError; }]);
  await assert.rejects(() => run({ scope, operation: SIM, payload, send: t.send }), /expired/);
  assert.equal(t.keys.length, 1);
  assert.equal(store.pending({ scope, operation: SIM }).key, t.keys[0]);
});

test('blocked storage falls back to memory and still works', async () => {
  const blocked = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); }, key() { return null; }, length: 0 };
  const { run } = setup({ storage: blocked });
  const t = transport([networkError, ok()]);
  const res = await run({ scope, operation: SIM, payload, send: t.send });
  assert.equal(res.success, true);
  assert.equal(new Set(t.keys).size, 1);
});

test('api.js sends the Idempotency-Key header and reuses it on a network retry', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  let fail = true;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    if (fail) { fail = false; throw new TypeError('fetch failed'); }
    return new Response(JSON.stringify({ success: true, data: { transactionId: 'tx_9', status: 'queued' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const { simulatePurchase, simulateBatch } = await import('./api.js');
    const res = await simulatePurchase(payload);
    assert.equal(res.success, true);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.endsWith('/simulate/purchase'));
    assert.ok(calls[0].headers['Idempotency-Key']);
    assert.equal(calls[0].headers['Idempotency-Key'], calls[1].headers['Idempotency-Key']);
    assert.deepEqual(JSON.parse(calls[1].body), payload);

    calls.length = 0;
    await simulateBatch();
    assert.ok(calls[0].url.endsWith('/simulate/batch'));
    assert.ok(calls[0].headers['Idempotency-Key'].startsWith('batch-'));
    assert.equal(calls[0].body, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

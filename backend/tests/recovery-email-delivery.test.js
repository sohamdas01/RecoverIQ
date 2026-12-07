/**
 * send_recovery_message emails the recovery link through Brevo (mocked here: no request ever leaves
 * the test). Covers acceptance, invalid credentials, provider failures, unsupported channels and
 * repeated executions, and checks that neither the API key nor provider error text is exposed.
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { executeTool } from '../services/tools/index.js';
import { ReviewService } from '../services/review/index.js';
import { RecoveryOrchestrator } from '../services/recovery/index.js';
import { config, isBrevoEmailEnabled } from '../services/config/index.js';
import { __setBrevoTransportForTests, isBrevoEmailConfigured } from '../services/messaging/brevo-email.service.js';
import { getRecoveryDetails } from '../api/controllers/recovery.controller.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { createTestMerchant } from './helpers/auth-fixtures.js';

const uniq = () => crypto.randomUUID().slice(0, 8);
const FAKE_KEY = `xkeysib-test-only-${uniq()}`;
const PROVIDER_DETAIL = 'PROVIDER-INTERNAL-DETAIL';

const axiosError = (status) => Object.assign(new Error(`Request failed with status code ${status}`), {
  response: { status, data: { code: 'unauthorized', message: `${PROVIDER_DETAIL} key ${FAKE_KEY}` } },
});

describe('Recovery link email delivery (Brevo, mocked)', () => {
  let M;
  let calls;
  let reply;
  const savedBrevo = { ...config.brevo };

  before(async () => {
    const merchant = await createTestMerchant('Brevo & Sons');
    const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: 'Asha <Verma>', email: `asha.${uniq()}@example.com` });
    M = { merchant, customer };
    Object.assign(config.brevo, { emailEnabled: true, apiKey: FAKE_KEY, senderEmail: 'recovery@sender.test', senderName: 'RecoverIQ Test', simulationAllowedRecipients: [] });
  });

  beforeEach(() => {
    calls = [];
    reply = async () => ({ status: 201, data: { messageId: `<${uniq()}@smtp-relay.mailin.fr>` } });
    __setBrevoTransportForTests(async (req) => { calls.push(req); return reply(req); });
  });

  after(async () => {
    __setBrevoTransportForTests(null);
    Object.assign(config.brevo, savedBrevo);
    await disconnectKafka().catch(() => {});
    await disconnectRedis().catch(() => {});
    await closeDatabasePool();
  });

  const failedPayment = (extra = {}) => createTransaction({
    merchantId: M.merchant.id, customerId: M.customer.id, amount: 1499, currency: 'INR', paymentMethod: 'card',
    status: 'failed', failureReason: 'card_expired', attemptCount: 1, ...extra,
  });
  const send = (tx, channel = 'email') => executeTool('send_recovery_message', { transactionId: tx.id, channel });
  const links = async (txId) => (await pool.query('SELECT id, token, used_at, expires_at FROM recovery_links WHERE transaction_id = $1', [txId])).rows;
  const sentMessages = async (txId) => (await pool.query(
    "SELECT id, channel, details FROM messages WHERE transaction_id = $1 AND event_taken = 'recovery_link_sent' ORDER BY created_at", [txId]
  )).rows;
  const assertNoSecrets = (value, what) => {
    const text = JSON.stringify(value);
    assert.ok(!text.includes(FAKE_KEY), `${what} must not contain the API key`);
    assert.ok(!text.includes(PROVIDER_DETAIL), `${what} must not contain provider error text`);
  };
  async function captureLogs(fn) {
    const logged = [];
    const saved = { log: console.log, warn: console.warn, error: console.error };
    for (const k of Object.keys(saved)) console[k] = (...a) => { logged.push(a.map(String).join(' ')); };
    try { return { result: await fn(), logText: logged.join('\n') }; } finally { Object.assign(console, saved); }
  }

  it('success: Brevo accepts the email; its messageId and status are recorded on the message', async () => {
    const tx = await failedPayment();
    const { result: res, logText } = await captureLogs(() => send(tx));

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.output.sent, true);
    assert.strictEqual(res.output.delivery.status, 'accepted');
    assert.match(res.output.delivery.providerMessageId, /@smtp-relay\.mailin\.fr>$/);

    assert.strictEqual(calls.length, 1, 'exactly one request to Brevo');
    const [req] = calls;
    assert.strictEqual(req.url, 'https://api.brevo.com/v3/smtp/email');
    assert.strictEqual(req.headers['api-key'], FAKE_KEY);
    assert.deepStrictEqual(req.data.sender, { email: 'recovery@sender.test', name: 'RecoverIQ Test' });
    assert.deepStrictEqual(req.data.to, [{ email: M.customer.email, name: 'Asha <Verma>' }]);
    const [link] = await links(tx.id);
    const url = `${config.frontendUrl}/recover/${link.token}`;
    for (const body of [req.data.htmlContent, req.data.textContent]) {
      assert.ok(body.includes('₹1,499.00'), 'amount and currency');
      assert.ok(body.includes(url), 'signed recovery URL');
      assert.ok(/expires on .+ IST/.test(body), 'expiry');
    }
    assert.ok(req.data.htmlContent.includes('Brevo &amp; Sons'), 'merchant name, escaped');
    assert.ok(req.data.htmlContent.includes('Asha &lt;Verma&gt;'), 'customer name, escaped');
    assert.ok(!req.data.htmlContent.includes('<Verma>'), 'no raw HTML from data');
    assert.ok(req.data.textContent.includes('Brevo & Sons') && req.data.textContent.includes('Hi Asha <Verma>,'));

    const [msg] = await sentMessages(tx.id);
    assert.strictEqual(msg.channel, 'email');
    assert.strictEqual(msg.details.delivery.status, 'accepted');
    assert.strictEqual(msg.details.delivery.providerMessageId, res.output.delivery.providerMessageId);
    assert.strictEqual(msg.details.recoveryLinkId, link.id);
    assert.strictEqual(msg.details.recoveryUrl, url);

    assert.ok(logText.includes('email accepted'), 'outcome is logged');
    for (const secret of [FAKE_KEY, M.customer.email, link.token]) assert.ok(!logText.includes(secret), 'no key, recipient or token in logs');
  });

  it('invalid credentials: not marked delivered, link kept and usable, no key or provider text exposed', async () => {
    const tx = await failedPayment();
    reply = async () => { throw axiosError(401); };
    const { result: res, logText } = await captureLogs(() => send(tx));

    assert.strictEqual(res.success, true, 'the recovery link itself was created');
    assert.strictEqual(res.output.sent, false);
    assert.deepStrictEqual({ status: res.output.delivery.status, reason: res.output.delivery.reason }, { status: 'rejected', reason: 'INVALID_CREDENTIALS' });
    assert.ok(res.output.recoveryUrl, 'merchant still has the link');

    const [link] = await links(tx.id);
    assert.strictEqual(link.used_at, null);
    const [msg] = await sentMessages(tx.id);
    assert.strictEqual(msg.details.delivery.status, 'rejected');
    assert.strictEqual(msg.details.delivery.providerMessageId, undefined);
    assertNoSecrets(res, 'tool result');
    assertNoSecrets(msg.details, 'message record');
    assert.ok(!logText.includes(FAKE_KEY) && !logText.includes(PROVIDER_DETAIL), 'logs');

    const out = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await getRecoveryDetails({ params: { token: link.token } }, out, (err) => { throw err; });
    assert.strictEqual(out.statusCode, 200, 'the customer page still opens');

    // Nothing reached the customer, so a later execution may email (credentials fixed).
    reply = async () => ({ status: 201, data: { messageId: '<retry@smtp-relay.mailin.fr>' } });
    const retry = await send(tx);
    assert.strictEqual(retry.output.delivery.status, 'accepted');
    assert.strictEqual(calls.length, 2);
  });

  it('provider failure (5xx) or unreachable: failed, not sent, link kept', async () => {
    for (const [fail, reason] of [
      [async () => { throw axiosError(503); }, 'PROVIDER_UNAVAILABLE'],
      [async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND api.brevo.com'), { code: 'ENOTFOUND' }); }, 'PROVIDER_UNREACHABLE'],
    ]) {
      const tx = await failedPayment();
      reply = fail;
      const res = await send(tx);
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.output.sent, false);
      assert.deepStrictEqual({ status: res.output.delivery.status, reason: res.output.delivery.reason }, { status: 'failed', reason });
      assert.strictEqual((await links(tx.id)).length, 1);
      assert.strictEqual((await sentMessages(tx.id))[0].details.delivery.status, 'failed');
      assertNoSecrets(res, 'tool result');
    }
  });

  it('timeout: unconfirmed, and a repeated execution does not email again', async () => {
    const tx = await failedPayment();
    reply = async () => { throw Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' }); };
    const first = await send(tx);
    assert.strictEqual(first.output.sent, false);
    assert.strictEqual(first.output.delivery.status, 'unconfirmed');

    reply = async () => ({ status: 201, data: { messageId: '<second@smtp-relay.mailin.fr>' } });
    const second = await send(tx);
    assert.strictEqual(calls.length, 1, 'Brevo may have accepted the first email: no second send');
    assert.strictEqual(second.output.deduplicated, true);
    assert.strictEqual(second.output.linkToken, first.output.linkToken);
  });

  it('unsupported channels (SMS, WhatsApp) are refused: nothing created, nothing sent', async () => {
    for (const channel of ['sms', 'whatsapp']) {
      const tx = await failedPayment();
      const res = await send(tx, channel);
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.output.errorCode, 'UNSUPPORTED_CHANNEL');
      assert.match(res.error, /only be sent by email/);
      assert.strictEqual((await links(tx.id)).length, 0);
      assert.strictEqual((await sentMessages(tx.id)).length, 0);
    }
    assert.strictEqual(calls.length, 0);

    const tx = await failedPayment({ amount: 65000 });
    const orch = await RecoveryOrchestrator.orchestrateRecovery({
      transaction: tx,
      customer: M.customer,
      options: { agent2Proposal: { agentName: 'RecoveryExecutor', agentVersion: 'v1.0', proposedAction: 'attempt_recovery', parameters: {}, confidence: 0.9, rationale: 'Needs approval', reasonCodes: ['HIGH_VALUE'] } },
    });
    assert.strictEqual(orch.decision.status, 'pending_review');
    await assert.rejects(
      () => ReviewService.modifyCase(orch.decision.id, { system: true, reviewerId: 'email-test', modifiedAction: 'send_recovery_message', modifiedParams: { channel: 'sms' }, reasoning: 'sms' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_PARAMETER' && /only be sent by email/.test(err.message),
    );
    assert.strictEqual((await pool.query('SELECT status FROM decisions WHERE id = $1', [orch.decision.id])).rows[0].status, 'pending_review');
    assert.strictEqual(calls.length, 0);
  });

  it('duplicate execution: one email and one link per payment, sequential or concurrent', async () => {
    const tx = await failedPayment();
    const first = await send(tx);
    const again = await send(tx);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(again.success, true);
    assert.strictEqual(again.output.deduplicated, true);
    assert.strictEqual(again.output.sent, true);
    assert.strictEqual(again.output.linkToken, first.output.linkToken);
    assert.strictEqual(again.output.delivery.providerMessageId, first.output.delivery.providerMessageId);
    assert.strictEqual((await links(tx.id)).length, 1);
    assert.strictEqual((await sentMessages(tx.id)).length, 1);

    const tx2 = await failedPayment();
    const results = await Promise.all([send(tx2), send(tx2), send(tx2)]);
    assert.strictEqual(calls.length, 2, 'one more email, for the second payment only');
    assert.strictEqual((await links(tx2.id)).length, 1);
    assert.strictEqual(results.filter((r) => r.output.deduplicated).length, 2);
  });

  it('Human Review change to send_recovery_message emails the link and records the delivery', async () => {
    const tx = await failedPayment({ amount: 65000 });
    const orch = await RecoveryOrchestrator.orchestrateRecovery({
      transaction: tx,
      customer: M.customer,
      options: { agent2Proposal: { agentName: 'RecoveryExecutor', agentVersion: 'v1.0', proposedAction: 'attempt_recovery', parameters: {}, confidence: 0.9, rationale: 'Needs approval', reasonCodes: ['HIGH_VALUE'] } },
    });
    const res = await ReviewService.modifyCase(orch.decision.id, {
      system: true, reviewerId: 'email-test', modifiedAction: 'send_recovery_message', modifiedParams: { channel: 'email' }, reasoning: 'Email the link',
    });
    assert.strictEqual(res.execution.success, true);
    assert.strictEqual(calls.length, 1);
    const action = (await pool.query("SELECT status, result FROM actions WHERE decision_id = $1 AND tool_name = 'send_recovery_message'", [orch.decision.id])).rows[0];
    assert.strictEqual(action.status, 'success');
    assert.strictEqual(action.result.delivery.status, 'accepted');
    assert.strictEqual((await pool.query('SELECT status, final_action FROM decisions WHERE id = $1', [orch.decision.id])).rows[0].final_action, 'send_recovery_message');
    assert.notStrictEqual((await pool.query('SELECT status FROM transactions WHERE id = $1', [tx.id])).rows[0].status, 'recovered');
    assert.strictEqual((await pool.query('SELECT count(*)::int AS n FROM razorpay_orders WHERE transaction_id = $1', [tx.id])).rows[0].n, 0);
  });

  it('simulated payments are emailed only to allow-listed recipients', async () => {
    const tx = await failedPayment({ metadata: { simulated: true, trigger: 'batch_generator' } });
    const skipped = await send(tx);
    assert.strictEqual(skipped.success, true, 'link still created');
    assert.strictEqual(skipped.output.sent, false);
    assert.deepStrictEqual({ status: skipped.output.delivery.status, reason: skipped.output.delivery.reason }, { status: 'skipped', reason: 'SIMULATED_RECIPIENT_NOT_ALLOWED' });
    assert.strictEqual(calls.length, 0);

    config.brevo.simulationAllowedRecipients = [M.customer.email.toLowerCase()];
    try {
      const tx2 = await failedPayment({ metadata: { simulated: true } });
      const allowed = await send(tx2);
      assert.strictEqual(allowed.output.delivery.status, 'accepted');
      assert.strictEqual(calls.length, 1);
    } finally {
      config.brevo.simulationAllowedRecipients = [];
    }
  });

  it('BREVO_EMAIL_ENABLED: missing, empty or invalid means off; only "true" turns delivery on', () => {
    assert.strictEqual(savedBrevo.emailEnabled, false, 'the test run leaves BREVO_EMAIL_ENABLED unset: off');
    for (const value of [undefined, null, '', '   ', 'false', '0', '1', 'yes', 'on', 'enabled', 'truee', 'true,false']) {
      assert.strictEqual(isBrevoEmailEnabled(value), false, String(value));
    }
    for (const value of ['true', 'TRUE', ' True ']) assert.strictEqual(isBrevoEmailEnabled(value), true, value);
  });

  it('enabled: the email request is made (mocked transport)', async () => {
    assert.strictEqual(config.brevo.emailEnabled, true);
    assert.strictEqual(isBrevoEmailConfigured(), true);
    const res = await send(await failedPayment());
    assert.strictEqual(res.output.delivery.status, 'accepted');
    assert.strictEqual(calls.length, 1);
  });

  it('disabled or missing switch: link still created, delivery recorded as disabled, no request made', async () => {
    for (const emailEnabled of [false, undefined]) {
      config.brevo.emailEnabled = emailEnabled;
      try {
        assert.strictEqual(isBrevoEmailConfigured(), false, String(emailEnabled));
        for (const extra of [{}, { metadata: { simulated: true } }]) {
          const tx = await failedPayment(extra);
          const res = await send(tx);
          assert.strictEqual(res.success, true, 'recovery link created');
          assert.strictEqual(res.output.sent, false);
          assert.ok(res.output.recoveryUrl);
          assert.deepStrictEqual(
            { status: res.output.delivery.status, reason: res.output.delivery.reason },
            { status: 'not_configured', reason: 'EMAIL_DELIVERY_DISABLED' },
          );
          assert.strictEqual((await links(tx.id)).length, 1);
          assert.strictEqual((await sentMessages(tx.id))[0].details.delivery.reason, 'EMAIL_DELIVERY_DISABLED');
        }
      } finally {
        config.brevo.emailEnabled = true;
      }
    }
    assert.strictEqual(calls.length, 0, 'no Brevo request while disabled');
  });

  it('under the test runner the real Brevo transport is never used, even with a key set', async () => {
    __setBrevoTransportForTests(null);
    assert.strictEqual(isBrevoEmailConfigured(), false);
    const tx = await failedPayment();
    const res = await send(tx);
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.output.sent, false);
    assert.strictEqual(res.output.delivery.status, 'not_configured');
    assert.strictEqual(calls.length, 0);
  });
});

/**
 * Customer recovery links never reach logs.
 *
 * A send_recovery_message tool output carries linkToken (a JWT bearer token) and recoveryUrl
 * (<frontend>/recover/<token>). Lifecycle logs (ObservabilityService.recordLifecycleEvent, e.g.
 * action_executed) and the structured logger must not print either, at any depth, while keeping the
 * operational metadata. The tool output returned to the application and the database records are
 * unchanged.
 *
 * Assertions never print a token or URL: every check is a boolean with a fixed message.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { createTestMerchant } from './helpers/auth-fixtures.js';
import { redactRecoveryLinks, redactRecoveryLinkText, REDACTED_LINK, REDACTED_TOKEN } from '../services/logger/redact-recovery-links.js';
import { logger } from '../services/logger/index.js';
import { ObservabilityService, AUDIT_EVENT_TYPES } from '../services/observability/index.js';
import { RecoveryOrchestrator } from '../services/recovery/index.js';
import { ReviewService } from '../services/review/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { stopOutcomeConsumer } from '../kafka/consumers/outcome.consumer.js';
import { stopRecoveryConsumer } from '../kafka/consumers/recovery.consumer.js';

// A syntactically real JWT shape, built at runtime (not a real token).
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const FAKE_JWT = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ transactionId: crypto.randomUUID() })}.${crypto.randomBytes(16).toString('base64url')}`;
const FAKE_URL = `http://localhost:3000/recover/${FAKE_JWT}`;

/** Runs fn while capturing everything written through console.*; returns { result, lines }. */
async function captureConsole(fn) {
  const lines = [];
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const k of Object.keys(original)) {
    console[k] = (...args) => lines.push(args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' '));
  }
  try {
    const result = await fn();
    return { result, lines };
  } finally {
    Object.assign(console, original);
  }
}
const jsonLines = (lines) => lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

describe('Recovery links are redacted from logs', () => {
  let merchant;

  before(async () => {
    merchant = await createTestMerchant('Log Redaction');
  });

  after(async () => {
    await stopOutcomeConsumer().catch(() => {});
    await stopRecoveryConsumer().catch(() => {});
    await disconnectKafka().catch(() => {});
    await disconnectRedis().catch(() => {});
    await closeDatabasePool().catch(() => {});
  });

  it('redactRecoveryLinks removes link keys, /recover/ tokens and JWTs at any depth and keeps the rest', () => {
    const input = {
      toolName: 'send_recovery_message',
      success: true,
      output: {
        sent: false,
        linkCreated: true,
        messageId: 'msg-1',
        channel: 'email',
        linkToken: FAKE_JWT,
        recoveryUrl: FAKE_URL,
        delivery: { status: 'not_configured', reason: 'EMAIL_DELIVERY_DISABLED' },
        nested: [{ recoveryLink: FAKE_URL }, `see ${FAKE_URL}?utm=x for details`, `token ${FAKE_JWT} here`],
      },
      note: `GET /api/recover/${FAKE_JWT}/order failed`,
    };
    const snapshot = JSON.stringify(input);
    const out = redactRecoveryLinks(input);
    const text = JSON.stringify(out);

    assert.ok(!text.includes(FAKE_JWT), 'JWT survives redaction');
    assert.ok(!text.includes(FAKE_URL), 'recovery URL survives redaction');
    assert.ok(!/eyJ[A-Za-z0-9_-]+\./.test(text), 'a JWT-shaped string survives redaction');
    assert.strictEqual(out.output.linkToken, REDACTED_LINK);
    assert.strictEqual(out.output.recoveryUrl, REDACTED_LINK);
    assert.strictEqual(out.output.nested[0].recoveryLink, REDACTED_LINK);
    assert.strictEqual(out.output.nested[1], `see http://localhost:3000/recover/${REDACTED_TOKEN} for details`);
    assert.strictEqual(out.output.nested[2], `token ${REDACTED_TOKEN} here`);
    assert.strictEqual(out.note, `GET /api/recover/${REDACTED_TOKEN} failed`);
    // Safe operational metadata is untouched.
    assert.deepStrictEqual(
      { toolName: out.toolName, success: out.success, sent: out.output.sent, linkCreated: out.output.linkCreated, messageId: out.output.messageId, channel: out.output.channel, delivery: out.output.delivery },
      { toolName: 'send_recovery_message', success: true, sent: false, linkCreated: true, messageId: 'msg-1', channel: 'email', delivery: { status: 'not_configured', reason: 'EMAIL_DELIVERY_DISABLED' } }
    );
    assert.strictEqual(JSON.stringify(input), snapshot, 'the input object must not be modified');
    assert.strictEqual(redactRecoveryLinkText('plain text, no link'), 'plain text, no link');
    assert.strictEqual(redactRecoveryLinks(null), null);
  });

  it('recordLifecycleEvent: the stdout record has no token or URL; the returned/stored audit is unchanged', async () => {
    const { result: record, lines } = await captureConsole(() => ObservabilityService.recordLifecycleEvent({
      transactionId: 'txn_redaction_unit',
      caseId: 'case_redaction_unit',
      eventType: AUDIT_EVENT_TYPES.ACTION_EXECUTED,
      details: { toolName: 'send_recovery_message', success: true, durationMs: 12, output: { linkToken: FAKE_JWT, recoveryUrl: FAKE_URL, channel: 'email' } },
      persistToDb: false,
    }));
    const all = lines.join('\n');
    assert.ok(!all.includes(FAKE_JWT), 'JWT written to stdout');
    assert.ok(!all.includes(FAKE_URL), 'recovery URL written to stdout');
    const logged = jsonLines(lines).find((l) => l.event === AUDIT_EVENT_TYPES.ACTION_EXECUTED);
    assert.ok(logged, 'action_executed was logged');
    assert.strictEqual(logged.caseId, 'case_redaction_unit');
    assert.strictEqual(logged.details.toolName, 'send_recovery_message');
    assert.strictEqual(logged.details.success, true);
    assert.strictEqual(logged.details.output.channel, 'email');
    assert.strictEqual(logged.details.output.linkToken, REDACTED_LINK);
    assert.ok(!JSON.stringify(record).includes(FAKE_JWT), 'the returned log record is the redacted one');
  });

  it('structured logger: metadata and message strings never carry a token or URL', async () => {
    const log = logger.withComponent('redaction_test');
    const { lines } = await captureConsole(async () => {
      log.info('tool_output_logged', { event: 'tool_output_logged', caseId: 'case-x', toolName: 'send_recovery_message', result: { output: { linkToken: FAKE_JWT, recoveryUrl: FAKE_URL, sent: false } } });
      log.warn(`Recovery page ${FAKE_URL} could not be opened`, { caseId: 'case-y' });
    });
    const all = lines.join('\n');
    assert.ok(!all.includes(FAKE_JWT), 'JWT written by the structured logger');
    assert.ok(!all.includes(FAKE_URL), 'recovery URL written by the structured logger');
    const [first, second] = jsonLines(lines);
    assert.strictEqual(first.caseId, 'case-x');
    assert.strictEqual(first.action, 'send_recovery_message');
    assert.strictEqual(first.result.output.sent, false);
    assert.strictEqual(second.caseId, 'case-y');
    assert.match(second.event, /Recovery page http:\/\/localhost:3000\/recover\/\[REDACTED_TOKEN\] could not be opened/);
  });

  async function seedFailedPayment(amount) {
    const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: 'Redaction Customer', email: `redaction.${crypto.randomUUID()}@example.com` });
    const transaction = await createTransaction({
      merchantId: merchant.id, customerId: customer.id, amount, currency: 'INR', paymentMethod: 'card',
      status: 'failed', failureReason: 'card_expired', attemptCount: 1,
    });
    return { customer, transaction };
  }
  const linkFor = async (txId) => (await pool.query('SELECT token FROM recovery_links WHERE transaction_id = $1', [txId])).rows;

  it('autonomous send_recovery_message: action_executed log has no JWT or URL; tool output and DB unchanged', async () => {
    const { customer, transaction } = await seedFailedPayment(1499);
    const { result: orch, lines } = await captureConsole(() => RecoveryOrchestrator.orchestrateRecovery({
      transaction,
      customer,
      options: { agent2Proposal: { agentName: 'RecoveryExecutor', agentVersion: 'v1.0', proposedAction: 'send_recovery_message', parameters: { channel: 'email' }, confidence: 0.92, rationale: 'Redaction test', reasonCodes: ['CARD_EXPIRED'] } },
    }));

    assert.strictEqual(orch.decision.status, 'executed', 'the case ran autonomously');
    const links = await linkFor(transaction.id);
    assert.strictEqual(links.length, 1, 'one recovery link was created');
    const token = links[0].token;
    const all = lines.join('\n');
    assert.ok(!all.includes(token), 'the recovery link JWT appeared in a log line');
    assert.ok(!all.includes(`/recover/${token}`), 'the full recovery URL appeared in a log line');
    assert.ok(!/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./.test(all), 'a JWT appeared in a log line');

    const executed = jsonLines(lines).find((l) => l.event === AUDIT_EVENT_TYPES.ACTION_EXECUTED);
    assert.ok(executed, 'action_executed was logged');
    assert.strictEqual(executed.caseId, orch.decision.id);
    assert.strictEqual(executed.transactionId, transaction.id);
    assert.strictEqual(executed.details.toolName, 'send_recovery_message');
    assert.strictEqual(executed.details.success, true);
    assert.strictEqual(typeof executed.details.durationMs, 'number');
    assert.strictEqual(executed.details.output.channel, 'email');
    assert.strictEqual(executed.details.output.linkCreated, true);
    assert.strictEqual(executed.details.output.delivery.status, 'not_configured');
    assert.strictEqual(executed.details.output.linkToken, REDACTED_LINK);
    assert.strictEqual(executed.details.output.recoveryUrl, REDACTED_LINK);

    // The application still receives the real link, and the database records are unchanged.
    assert.ok(orch.executionResult.output.linkToken === token, 'tool output returned to the application lost its token');
    assert.ok(orch.executionResult.output.recoveryUrl.endsWith(`/recover/${token}`), 'tool output returned to the application lost its URL');
    const [action] = (await pool.query("SELECT result FROM actions WHERE decision_id = $1 AND tool_name = 'send_recovery_message'", [orch.decision.id])).rows;
    assert.ok(action.result.recoveryUrl.endsWith(`/recover/${token}`), 'the stored action result changed');
    const [audit] = (await pool.query("SELECT details FROM messages WHERE transaction_id = $1 AND event_taken = 'action_executed'", [transaction.id])).rows;
    assert.ok(audit.details.output.linkToken === token, 'the stored action_executed audit changed');
  });

  it('human review change to send_recovery_message: no log line carries the JWT or URL', async () => {
    const { customer, transaction } = await seedFailedPayment(65000); // above the ceiling: held for review
    const held = await RecoveryOrchestrator.orchestrateRecovery({
      transaction,
      customer,
      options: { agent2Proposal: { agentName: 'RecoveryExecutor', agentVersion: 'v1.0', proposedAction: 'attempt_recovery', parameters: {}, confidence: 0.9, rationale: 'Held for review', reasonCodes: ['HIGH_VALUE'] } },
    });
    assert.strictEqual(held.decision.status, 'pending_review');

    const { result: res, lines } = await captureConsole(() => ReviewService.modifyCase(held.decision.id, {
      system: true, reviewerId: 'redaction-test', modifiedAction: 'send_recovery_message', modifiedParams: { channel: 'email' }, reasoning: 'Redaction test',
    }));
    assert.strictEqual(res.execution?.success, true, 'the change executed');
    const links = await linkFor(transaction.id);
    assert.strictEqual(links.length, 1);
    const all = lines.join('\n');
    assert.ok(!all.includes(links[0].token), 'the recovery link JWT appeared in a review log line');
    assert.ok(!all.includes(`/recover/${links[0].token}`), 'the full recovery URL appeared in a review log line');
    const modified = jsonLines(lines).find((l) => l.event === AUDIT_EVENT_TYPES.HUMAN_MODIFIED);
    assert.ok(modified && modified.caseId === held.decision.id, 'human_modified was logged with its case');
    assert.ok(res.execution.output.linkToken === links[0].token, 'the review response lost the real link');
  });
});

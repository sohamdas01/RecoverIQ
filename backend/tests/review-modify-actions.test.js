/**
 * Human Review "Change the action": every option the dashboard offers
 * (frontend/src/lib/modify-actions.js) is accepted and carried out by ReviewService.modifyCase, with
 * exactly the parameters the dashboard sends. The values the old menu sent are rejected, and a direct
 * payment retry is never offered.
 *
 * Runs against isolated test infrastructure only (throwaway merchant; ML/GenAI unreachable, so the
 * orchestrator uses its deterministic fallbacks; no Razorpay call).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { MODIFY_ACTIONS, buildModifiedParams } from '../../frontend/src/lib/modify-actions.js';
import { ReviewService } from '../services/review/index.js';
import { RecoveryOrchestrator } from '../services/recovery/index.js';
import { SUPPORTED_ACTIONS } from '../services/policy/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { createTestMerchant } from './helpers/auth-fixtures.js';

const uniq = () => crypto.randomUUID().slice(0, 8);
const OLD_MENU_VALUES = ['RETRY_WITH_DISCOUNT', 'SWITCH_GATEWAY', 'SCHEDULE_RETRY', 'REQUEST_NEW_PAYMENT_METHOD', 'OFFER_ALTERNATIVE_GATEWAY'];

describe('Human Review Change Action: dashboard options match the backend', () => {
  let M;

  /** A case held for review: a high-value direct retry proposal (REQUIRE_APPROVAL). */
  async function heldCase() {
    const tx = await createTransaction({
      merchantId: M.merchant.id, customerId: M.customer.id, amount: 65000, currency: 'INR', paymentMethod: 'card',
      status: 'failed', failureReason: 'insufficient_funds', attemptCount: 1,
    });
    const orch = await RecoveryOrchestrator.orchestrateRecovery({
      transaction: tx,
      customer: M.customer,
      options: {
        agent2Proposal: {
          agentName: 'RecoveryExecutor', agentVersion: 'v1.0', proposedAction: 'attempt_recovery', parameters: {},
          confidence: 0.9, rationale: 'Direct retry proposal requiring approval', reasonCodes: ['HIGH_VALUE'],
        },
      },
    });
    assert.strictEqual(orch.decision.status, 'pending_review');
    return { tx, decision: orch.decision };
  }

  const actionRows = async (decisionId) => (await pool.query(
    'SELECT tool_name, status, tool_params FROM actions WHERE decision_id = $1 ORDER BY executed_at, id', [decisionId]
  )).rows;
  const decisionRow = async (id) => (await pool.query('SELECT status, final_action FROM decisions WHERE id = $1', [id])).rows[0];
  const txStatus = async (id) => (await pool.query('SELECT status FROM transactions WHERE id = $1', [id])).rows[0].status;

  before(async () => {
    const merchant = await createTestMerchant('Modify actions');
    const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Modify ${uniq()}`, email: `modify.${uniq()}@example.com` });
    M = { merchant, customer };
  });

  after(async () => {
    await disconnectKafka().catch(() => {});
    await disconnectRedis().catch(() => {});
    await closeDatabasePool();
  });

  it('offers only backend-supported actions, never a direct retry', () => {
    assert.deepStrictEqual(MODIFY_ACTIONS.map((a) => a.value), ['send_recovery_message', 'escalate_to_human', 'log_outcome']);
    for (const { value } of MODIFY_ACTIONS) assert.ok(SUPPORTED_ACTIONS.includes(value), value);
    assert.ok(!MODIFY_ACTIONS.some((a) => a.value === 'attempt_recovery' || a.value === 'schedule_retry'));
  });

  for (const option of MODIFY_ACTIONS) {
    it(`"${option.label}" (${option.value}) is accepted and carried out with the parameters the dashboard sends`, async () => {
      const { tx, decision } = await heldCase();
      const built = buildModifiedParams(option.value, { channel: 'sms' });
      assert.ok(built.params, JSON.stringify(built));

      const res = await ReviewService.modifyCase(decision.id, {
        system: true, reviewerId: 'modify-test', modifiedAction: option.value,
        modifiedParams: built.params, reasoning: `Reviewer chose ${option.value}`,
      });
      assert.strictEqual(res.execution?.success, true, JSON.stringify(res.execution));
      assert.strictEqual((await decisionRow(decision.id)).final_action, option.value);

      const acts = await actionRows(decision.id);
      const created = acts.filter((a) => a.tool_name === option.value);
      assert.strictEqual(created.length, 1);
      assert.strictEqual(created[0].status, 'success');
      if (option.value === 'send_recovery_message') assert.strictEqual(created[0].tool_params.channel, 'sms', 'chosen channel is used');
      assert.ok(!acts.some((a) => a.tool_name === 'attempt_recovery' && a.status === 'success'), 'no direct retry ran');
      assert.notStrictEqual(await txStatus(tx.id), 'recovered', 'no payment was marked recovered');
    });
  }

  it('the old menu values are rejected by the backend (400) and change nothing', async () => {
    const { decision } = await heldCase();
    for (const value of OLD_MENU_VALUES) {
      await assert.rejects(
        () => ReviewService.modifyCase(decision.id, { system: true, reviewerId: 'modify-test', modifiedAction: value, modifiedParams: {}, reasoning: 'old menu' }),
        (err) => err.statusCode === 400 && /Unsupported recovery action/.test(err.message),
        value,
      );
    }
    assert.strictEqual((await decisionRow(decision.id)).status, 'pending_review');
    assert.deepStrictEqual(await actionRows(decision.id), []);
  });
});

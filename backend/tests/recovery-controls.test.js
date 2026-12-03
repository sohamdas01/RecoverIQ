/**
 * Feature #15: retry cooldown + merchant recovery kill switch.
 *
 * Runs against the real PostgreSQL schema (migration 0002) so the persistence, atomicity and
 * tenant-isolation claims are tested for real, not mocked.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import axios from 'axios';
import { createApp } from '../app.js';
import { pool, closeDatabasePool } from '../db/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { createDecision, getDecisionById } from '../db/queries/decisions.queries.js';
import { getActionsByDecisionId } from '../db/queries/actions.queries.js';
import { getRecentMessages } from '../db/queries/messages.queries.js';
import { claimRecoveryAttempt } from '../db/queries/recovery-controls.queries.js';
import { loadRecoveryControls, enforceAtExecution } from '../services/policy/recovery-controls.js';
import { evaluatePolicy, RULE_IDS } from '../services/policy/index.js';
import { executeTool, executeAttemptRecovery } from '../services/tools/index.js';
import { DIRECT_RETRY_DISABLED_REASON } from '../services/policy/policy.types.js';
import { RecoveryOrchestrator } from '../services/recovery/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { stopRecoveryConsumer } from '../kafka/consumers/recovery.consumer.js';
import { stopOutcomeConsumer } from '../kafka/consumers/outcome.consumer.js';
import { createTestMerchant, createTestUser, bearer } from './helpers/auth-fixtures.js';
import { processOutcomeMessage } from '../kafka/consumers/outcome.consumer.js';
import { config } from '../services/config/index.js';

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uniq = () => crypto.randomBytes(4).toString('hex');
const COOLDOWN_MIN = 15;

describe('Feature #15: retry cooldown and merchant kill switch', () => {
  let server;
  let http;
  const tenant = {};

  async function seedTenant(label) {
    const merchant = await createTestMerchant(`Controls ${label}`);
    const admin = await createTestUser({ merchantId: merchant.id, role: 'admin' });
    const reviewer = await createTestUser({ merchantId: merchant.id, role: 'reviewer' });
    const viewer = await createTestUser({ merchantId: merchant.id, role: 'viewer' });
    const customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Controls ${label} ${uniq()}`, email: `controls.${label}.${uniq()}@example.com` });
    return { merchant, admin, reviewer, viewer, customer };
  }

  const newTx = (t, overrides = {}) => createTransaction({
    merchantId: t.merchant.id,
    customerId: t.customer.id,
    amount: 60000,
    currency: 'INR',
    paymentMethod: 'card',
    status: 'failed',
    failureReason: 'insufficient_funds',
    attemptCount: 1,
    ...overrides,
  });

  // A case held for review whose approval would run a direct payment attempt.
  const pendingAttemptCase = (transaction, params = {}) => createDecision({
    transactionId: transaction.id,
    recommendedAction: 'attempt_recovery',
    guardrailResult: 'REQUIRE_APPROVAL',
    reasoning: 'Seeded pending attempt_recovery case',
    status: 'pending_review',
    mlScore: 0.9,
    agentAnalystResponse: { agent2: { proposedAction: 'attempt_recovery', parameters: params } },
  });

  const setLastAttempt = (txId, minutesAgo) => pool.query(
    "UPDATE transactions SET last_recovery_attempt_at = now() - make_interval(secs => $2::double precision) WHERE id = $1",
    [txId, minutesAgo * 60]
  );
  const killSwitch = (user, body) => http.post('/api/merchant/config/kill-switch', body, { headers: bearer(user.token) });
  const getConfig = (user) => http.get('/api/merchant/config', { headers: bearer(user.token) });
  const approve = (user, caseId) => http.post(`/api/admin/recovery-cases/${caseId}/approve`, { reasoning: 'test approval' }, { headers: bearer(user.token) });
  const policyFor = async (tx, action, extra = {}) => evaluatePolicy({
    transaction: { id: tx.id, amount: Number(tx.amount), currency: 'INR', status: tx.status, failureReason: tx.failureReason, attemptCount: 1 },
    proposedAction: action,
    mlPrediction: { probability: 0.9 },
    recoveryControls: await loadRecoveryControls(tx.id),
    ...extra,
  });

  before(async () => {
    const app = createApp();
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    http = axios.create({ baseURL: `http://localhost:${server.address().port}`, validateStatus: () => true });
    tenant.A = await seedTenant('A');
    tenant.B = await seedTenant('B');
  });

  after(async () => {
    await pool.query('UPDATE merchants SET recovery_paused = false WHERE id = ANY($1)', [[tenant.A?.merchant.id, tenant.B?.merchant.id].filter(Boolean)]).catch(() => {});
    if (server) await new Promise((resolve) => server.close(resolve));
    await stopRecoveryConsumer().catch(() => {});
    await stopOutcomeConsumer().catch(() => {});
    await disconnectKafka().catch(() => {});
    await disconnectRedis();
    await closeDatabasePool();
  });

  // ---------------------------------------------------------------------------
  describe('A. Retry cooldown', () => {
    it('blocks a repeated attempt and states when the payment is eligible again', async () => {
      const tx = await newTx(tenant.A);
      assert.strictEqual((await claimRecoveryAttempt(tx.id, COOLDOWN_MIN)).claimed, true);
      assert.strictEqual((await claimRecoveryAttempt(tx.id, COOLDOWN_MIN)).claimed, false);

      const controls = await loadRecoveryControls(tx.id);
      assert.strictEqual(controls.cooldown.active, true);
      const gap = new Date(controls.cooldown.nextEligibleAt) - new Date(controls.cooldown.lastAttemptAt);
      assert.strictEqual(gap, COOLDOWN_MIN * 60000);

      const result = await policyFor(tx, 'attempt_recovery');
      assert.strictEqual(result.decision, 'BLOCK');
      assert.strictEqual(result.ruleId, RULE_IDS.RETRY_COOLDOWN);
      assert.strictEqual(result.nextEligibleAt, controls.cooldown.nextEligibleAt);
      assert.match(result.reason, /Retry cooldown active/);

      // A reviewer's approval does not lift the cooldown.
      const approved = await policyFor(tx, 'attempt_recovery', { humanApproval: true, merchantApproved: true });
      assert.strictEqual(approved.ruleId, RULE_IDS.RETRY_COOLDOWN);

      // The cooldown is about payment attempts; a recovery link is not one.
      const link = await policyFor(tx, 'send_recovery_message');
      assert.notStrictEqual(link.ruleId, RULE_IDS.RETRY_COOLDOWN);
    });

    it('becomes eligible once 15 minutes have passed', async () => {
      const tx = await newTx(tenant.A);
      await setLastAttempt(tx.id, COOLDOWN_MIN - 1);
      assert.strictEqual((await loadRecoveryControls(tx.id)).cooldown.active, true);
      assert.strictEqual((await claimRecoveryAttempt(tx.id, COOLDOWN_MIN)).claimed, false);

      await setLastAttempt(tx.id, COOLDOWN_MIN + 0.05);
      assert.strictEqual((await loadRecoveryControls(tx.id)).cooldown.active, false);
      assert.notStrictEqual((await policyFor(tx, 'attempt_recovery')).ruleId, RULE_IDS.RETRY_COOLDOWN);
      assert.strictEqual((await claimRecoveryAttempt(tx.id, COOLDOWN_MIN)).claimed, true);
    });

    it('lets exactly one of many concurrent attempts through', async () => {
      const tx = await newTx(tenant.A);
      const claims = await Promise.all(Array.from({ length: 20 }, () => claimRecoveryAttempt(tx.id, COOLDOWN_MIN)));
      assert.strictEqual(claims.filter((c) => c.claimed).length, 1);

      const tx2 = await newTx(tenant.A);
      const gates = await Promise.all(Array.from({ length: 10 }, () => enforceAtExecution('attempt_recovery', { transactionId: tx2.id })));
      assert.strictEqual(gates.filter((g) => g.allowed).length, 1);
      assert.ok(gates.filter((g) => !g.allowed).every((g) => g.ruleId === RULE_IDS.RETRY_COOLDOWN && g.nextEligibleAt));
    });

    it('survives a backend restart (state lives in PostgreSQL, read by a fresh process)', async () => {
      const tx = await newTx(tenant.A);
      assert.strictEqual((await claimRecoveryAttempt(tx.id, COOLDOWN_MIN)).claimed, true);

      // A brand-new Node process has no memory of this one: no shared variables, a new DB pool.
      const script = `
        const { loadRecoveryControls, enforceAtExecution } = await import('./services/policy/recovery-controls.js');
        const { closeDatabasePool } = await import('./db/index.js');
        const controls = await loadRecoveryControls(${JSON.stringify(tx.id)});
        const gate = await enforceAtExecution('attempt_recovery', { transactionId: ${JSON.stringify(tx.id)} });
        console.log(JSON.stringify({ active: controls.cooldown.active, allowed: gate.allowed, ruleId: gate.ruleId }));
        await closeDatabasePool();
        process.exit(0);`;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: BACKEND_DIR, encoding: 'utf8' });
      const result = JSON.parse(out.trim().split('\n').pop());
      assert.deepStrictEqual(result, { active: true, allowed: false, ruleId: RULE_IDS.RETRY_COOLDOWN });
    });

    it('refuses an approval inside the cooldown with 409 and keeps the case pending; once it passes the direct retry is still refused', async () => {
      const tx = await newTx(tenant.A);
      const decision = await pendingAttemptCase(tx, { forceMockSuccess: false });
      await setLastAttempt(tx.id, 2);

      const refused = await approve(tenant.A.reviewer, decision.id);
      assert.strictEqual(refused.status, 409);
      assert.strictEqual(refused.data.code, 'RETRY_COOLDOWN_ACTIVE');
      assert.ok(refused.data.details.nextEligibleAt);
      assert.strictEqual((await getDecisionById(decision.id)).decision.status, 'pending_review');
      assert.strictEqual((await getActionsByDecisionId(decision.id)).length, 0);

      // Cooldown over: the approval passes the policy but the execution refuses the direct retry.
      await setLastAttempt(tx.id, COOLDOWN_MIN + 1);
      const stampBefore = (await loadRecoveryControls(tx.id)).cooldown.lastAttemptAt;
      const disabled = await approve(tenant.A.reviewer, decision.id);
      assert.strictEqual(disabled.status, 409, JSON.stringify(disabled.data));
      assert.strictEqual(disabled.data.code, 'DIRECT_RETRY_DISABLED');
      assert.strictEqual(disabled.data.details.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
      assert.strictEqual((await getDecisionById(decision.id)).decision.status, 'pending_review');
      const acts = await getActionsByDecisionId(decision.id);
      assert.strictEqual(acts.length, 1);
      assert.strictEqual(acts[0].status, 'skipped');
      assert.strictEqual((await loadRecoveryControls(tx.id)).cooldown.lastAttemptAt, stampBefore, 'the refused retry claimed no cooldown');
      assert.strictEqual((await pool.query('SELECT status FROM transactions WHERE id = $1', [tx.id])).rows[0].status, 'failed');
    });

    it('two approvals racing on one payment never run a payment attempt', async () => {
      const tx = await newTx(tenant.A);
      const first = await pendingAttemptCase(tx, { forceMockSuccess: false });
      const second = await pendingAttemptCase(tx, { forceMockSuccess: true });

      const [r1, r2] = await Promise.all([approve(tenant.A.reviewer, first.id), approve(tenant.A.admin, second.id)]);
      assert.deepStrictEqual([r1.status, r2.status], [409, 409], JSON.stringify([r1.data, r2.data]));
      assert.deepStrictEqual([r1.data.code, r2.data.code], ['DIRECT_RETRY_DISABLED', 'DIRECT_RETRY_DISABLED']);

      // Real runs end 'success' or 'failed'; a refusal is recorded as 'skipped'.
      const ran = (await pool.query(
        "SELECT COUNT(*)::int AS n FROM actions WHERE decision_id = ANY($1) AND tool_name = 'attempt_recovery' AND status IN ('success', 'failed')",
        [[first.id, second.id]]
      )).rows[0].n;
      assert.strictEqual(ran, 0, 'no payment attempt may run');
      const skipped = (await pool.query(
        "SELECT COUNT(*)::int AS n FROM actions WHERE decision_id = ANY($1) AND status = 'skipped' AND result ->> 'ruleId' = 'RULE_DIRECT_RETRY_DISABLED'",
        [[first.id, second.id]]
      )).rows[0].n;
      assert.strictEqual(skipped, 2, 'each refused approval is recorded as skipped, never as executed');
      const after = (await pool.query('SELECT status, attempt_count, last_recovery_attempt_at FROM transactions WHERE id = $1', [tx.id])).rows[0];
      assert.deepStrictEqual(after, { status: 'failed', attempt_count: 1, last_recovery_attempt_at: null });
    });
  });

  // ---------------------------------------------------------------------------
  describe('B. Merchant kill switch', () => {
    it('is off by default and readable through the merchant configuration API', async () => {
      const res = await getConfig(tenant.A.viewer);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.data.recovery.killSwitch.enabled, false);
      assert.strictEqual(res.data.data.recovery.cooldown.minutes, COOLDOWN_MIN);
      assert.strictEqual(res.data.data.guardrails.autoRetryCooldownMinutes, COOLDOWN_MIN);
    });

    it('only merchant admins can change it, with validated input', async () => {
      assert.strictEqual((await killSwitch(tenant.A.viewer, { enabled: true })).status, 403);
      assert.strictEqual((await killSwitch(tenant.A.reviewer, { enabled: true })).status, 403);
      assert.strictEqual((await http.post('/api/merchant/config/kill-switch', { enabled: true })).status, 401);
      assert.strictEqual((await killSwitch(tenant.A.admin, { enabled: 'yes' })).status, 400);
      assert.strictEqual((await killSwitch(tenant.A.admin, { enabled: true, reason: 'x'.repeat(501) })).status, 400);
      assert.strictEqual((await getConfig(tenant.A.admin)).data.data.recovery.killSwitch.enabled, false);
    });

    it('one merchant cannot change or see another merchant\'s switch', async () => {
      // A tries to target B by id; the server ignores it and acts on A only.
      const res = await killSwitch(tenant.A.admin, { enabled: true, reason: 'Incident drill', merchantId: tenant.B.merchant.id });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.data.merchant.id, tenant.A.merchant.id);
      assert.strictEqual(res.data.data.recovery.killSwitch.enabled, true);
      assert.strictEqual(res.data.data.recovery.killSwitch.changedBy, tenant.A.admin.user.id);

      const b = await getConfig(tenant.B.admin);
      assert.strictEqual(b.data.data.merchant.id, tenant.B.merchant.id);
      assert.strictEqual(b.data.data.recovery.killSwitch.enabled, false);
      assert.ok(!JSON.stringify(b.data).includes('Incident drill'));
    });

    it('blocks automated actions in the Policy Engine, even with human approval', async () => {
      const tx = await newTx(tenant.A, { amount: 1500 });
      for (const action of ['attempt_recovery', 'schedule_retry', 'send_recovery_message']) {
        for (const extra of [{}, { humanApproval: true, merchantApproved: true }]) {
          const result = await policyFor(tx, action, extra);
          assert.strictEqual(result.decision, 'BLOCK', action);
          assert.strictEqual(result.ruleId, RULE_IDS.MERCHANT_KILL_SWITCH, action);
        }
      }
      for (const action of ['escalate_to_human', 'log_outcome']) {
        const result = await policyFor(tx, action);
        assert.ok(!result.appliedRules.includes(RULE_IDS.MERCHANT_KILL_SWITCH), action);
      }
      // Merchant B is unaffected.
      const txB = await newTx(tenant.B, { amount: 1500 });
      assert.ok(!(await policyFor(txB, 'send_recovery_message')).appliedRules.includes(RULE_IDS.MERCHANT_KILL_SWITCH));
    });

    it('the execution gate refuses automated tools but still runs escalation and its audit record', async () => {
      const tx = await newTx(tenant.A, { amount: 1500 });
      for (const tool of ['attempt_recovery', 'schedule_retry', 'send_recovery_message']) {
        const res = await executeTool(tool, { transactionId: tx.id, customerId: tenant.A.customer.id });
        assert.strictEqual(res.success, false, tool);
        assert.strictEqual(res.output.ruleId, RULE_IDS.MERCHANT_KILL_SWITCH, tool);
      }
      // No payment attempt was claimed while paused.
      assert.strictEqual((await loadRecoveryControls(tx.id)).cooldown.lastAttemptAt, null);

      const escalation = await executeTool('escalate_to_human', { transactionId: tx.id, reason: 'Paused merchant, needs a person', priority: 'high' });
      assert.strictEqual(escalation.success, true);
      const messages = await getRecentMessages(200, { merchantId: tenant.A.merchant.id });
      assert.ok(messages.some((m) => m.transactionId === tx.id && m.eventTaken === 'escalated'));
    });

    it('a pipeline run while paused never executes an automated action and is still audited', async () => {
      const tx = await newTx(tenant.A, { amount: 2500, failureReason: 'card_expired' });
      const result = await RecoveryOrchestrator.orchestrateRecovery({ transaction: tx, customer: tenant.A.customer });
      const proposed = result.decision.recommendedAction;
      if (['attempt_recovery', 'schedule_retry', 'send_recovery_message'].includes(proposed)) {
        assert.strictEqual(result.decision.guardrailResult, 'BLOCK');
        assert.strictEqual(result.decision.status, 'blocked');
        assert.strictEqual(result.decision.agentAnalystResponse.policy.primaryRuleId, RULE_IDS.MERCHANT_KILL_SWITCH);
      }
      const actionsRun = (await getActionsByDecisionId(result.decision.id))
        .filter((a) => ['attempt_recovery', 'schedule_retry', 'send_recovery_message'].includes(a.toolName) && a.status === 'success');
      assert.strictEqual(actionsRun.length, 0);
      const messages = await getRecentMessages(200, { merchantId: tenant.A.merchant.id });
      assert.ok(messages.some((m) => m.transactionId === tx.id && m.eventTaken === 'policy_evaluated'), 'policy evaluation is audited');
    });

    it('approval is refused (not bypassed), modify-to-escalation and reject still work', async () => {
      const tx = await newTx(tenant.A);
      const decision = await pendingAttemptCase(tx);
      const refused = await approve(tenant.A.reviewer, decision.id);
      assert.strictEqual(refused.status, 409);
      assert.strictEqual(refused.data.code, 'RECOVERY_PAUSED');
      assert.strictEqual((await getDecisionById(decision.id)).decision.status, 'pending_review');
      assert.strictEqual((await getActionsByDecisionId(decision.id)).length, 0);

      const modified = await http.post(`/api/admin/recovery-cases/${decision.id}/modify`,
        { modifiedAction: 'escalate_to_human', modifiedParams: { reason: 'Recovery paused', priority: 'high' }, reasoning: 'Hand to support' },
        { headers: bearer(tenant.A.reviewer.token) });
      assert.strictEqual(modified.status, 200, JSON.stringify(modified.data));
      assert.strictEqual(modified.data.execution.executed, true);

      const tx2 = await newTx(tenant.A);
      const toReject = await pendingAttemptCase(tx2);
      const rejected = await http.post(`/api/admin/recovery-cases/${toReject.id}/reject`, { reasoning: 'Not now' }, { headers: bearer(tenant.A.reviewer.token) });
      assert.strictEqual(rejected.status, 200);
      assert.strictEqual(rejected.data.execution.executed, false);
    });

    it('turning it off restores automated recovery', async () => {
      const off = await killSwitch(tenant.A.admin, { enabled: false });
      assert.strictEqual(off.status, 200);
      assert.strictEqual(off.data.data.recovery.killSwitch.enabled, false);

      // An automated recovery link runs again.
      const tx = await newTx(tenant.A, { amount: 1500 });
      const linkCase = await createDecision({
        transactionId: tx.id,
        recommendedAction: 'send_recovery_message',
        guardrailResult: 'REQUIRE_APPROVAL',
        reasoning: 'Seeded pending send_recovery_message case',
        status: 'pending_review',
        mlScore: 0.9,
        agentAnalystResponse: { agent2: { proposedAction: 'send_recovery_message', parameters: {} } },
      });
      const ok = await approve(tenant.A.reviewer, linkCase.id);
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.data));
      assert.strictEqual(ok.data.execution.executed, true);

      // A direct retry is no longer refused as paused, only as disabled.
      const tx2 = await newTx(tenant.A);
      const attemptCase = await pendingAttemptCase(tx2);
      const refused = await approve(tenant.A.reviewer, attemptCase.id);
      assert.strictEqual(refused.status, 409);
      assert.strictEqual(refused.data.code, 'DIRECT_RETRY_DISABLED');
    });
  });

  // ---------------------------------------------------------------------------
  // Regression: the final execution gate refuses an action the policy allowed. The decision must
  // not read as executed anywhere, the refusal reason must be recorded, the original policy
  // evaluation must survive, and no payment attempt may happen.
  describe('C. Execution-gate race keeps audit state consistent', () => {
    // What the policy saw: a read taken just before the state changed (cooldown claimed / switch on).
    const STALE_CLEAR_READ = () => ({
      unavailable: false,
      killSwitch: { enabled: false, since: null, reason: null },
      cooldown: { minutes: COOLDOWN_MIN, lastAttemptAt: null, nextEligibleAt: null, active: false },
      checkedAt: new Date().toISOString(),
    });

    async function runWithStaleRead(tx, customer) {
      const original = RecoveryOrchestrator.loadRecoveryControls;
      RecoveryOrchestrator.loadRecoveryControls = async () => STALE_CLEAR_READ();
      try {
        return await RecoveryOrchestrator.orchestrateRecovery({ transaction: tx, customer });
      } finally {
        RecoveryOrchestrator.loadRecoveryControls = original;
      }
    }

    const txState = async (id) => (await pool.query(
      'SELECT status, attempt_count, last_recovery_attempt_at FROM transactions WHERE id = $1', [id]
    )).rows[0];

    async function assertRejectedConsistently(result, tx, ruleId, before, t) {
      // The stale read let the policy allow a direct payment attempt; the gate refused it.
      assert.strictEqual(result.agent2Proposal.proposedAction, 'attempt_recovery', 'test needs an attempt_recovery proposal');
      assert.strictEqual(result.policyResult.decision, 'ALLOW');
      assert.strictEqual(result.executionResult.blocked, true);
      assert.strictEqual(result.executionResult.output.ruleId, ruleId);

      // Returned decision and outcome
      assert.strictEqual(result.decision.status, 'blocked');
      assert.strictEqual(result.outcomeStatus, 'blocked');
      assert.strictEqual(result.outcomePayload.outcome, 'blocked');

      // Stored decision: blocked, no final action, refusal recorded, original policy preserved.
      const row = (await getDecisionById(result.decision.id)).decision;
      assert.strictEqual(row.status, 'blocked');
      assert.strictEqual(row.finalAction, null);
      assert.strictEqual(row.guardrailResult, 'ALLOW');
      assert.strictEqual(row.agentAnalystResponse.policy.decision, 'ALLOW');
      assert.ok(row.agentAnalystResponse.agent2, 'agent history preserved');
      const gate = row.agentAnalystResponse.executionGate;
      assert.strictEqual(gate.rejected, true);
      assert.strictEqual(gate.stage, 'execution_gate');
      assert.strictEqual(gate.ruleId, ruleId);
      assert.strictEqual(gate.policyDecisionAtEvaluation, 'ALLOW');
      assert.ok(gate.reason);

      // Action record: skipped, never success/failed.
      const acts = await getActionsByDecisionId(result.decision.id);
      assert.strictEqual(acts.length, 1);
      assert.strictEqual(acts[0].status, 'skipped');
      assert.strictEqual(acts[0].result.ruleId, ruleId);

      // Audit trail: a blocked event from the execution gate, and no "action executed" event.
      const msgs = (await getRecentMessages(500, { merchantId: t.merchant.id })).filter((m) => m.transactionId === tx.id);
      assert.ok(msgs.some((m) => m.eventTaken === 'policy_evaluated'), 'policy evaluation stays in the audit trail');
      assert.ok(msgs.some((m) => m.eventTaken === 'recovery_blocked' && m.details?.stage === 'execution_gate' && m.details?.primaryRuleId === ruleId));
      assert.ok(!msgs.some((m) => m.eventTaken === 'action_executed'), 'no action_executed event for a refused action');

      // Explanation API shown on the case page.
      const ex = await http.get(`/api/admin/recovery-cases/${result.decision.id}/explanation`, { headers: bearer(t.admin.token) });
      assert.strictEqual(ex.status, 200);
      assert.strictEqual(ex.data.data.status, 'blocked');
      assert.strictEqual(ex.data.data.policy.decision, 'ALLOW');
      assert.strictEqual(ex.data.data.executionGate.ruleId, ruleId);
      assert.strictEqual(ex.data.data.execution.success, false);

      // No payment attempt happened: payment untouched, attempt counter and cooldown stamp unchanged.
      const after = await txState(tx.id);
      assert.strictEqual(after.status, 'failed');
      assert.strictEqual(after.attempt_count, before.attempt_count);
      assert.strictEqual(String(after.last_recovery_attempt_at), String(before.last_recovery_attempt_at));

      // Outcome reconciliation (what the Kafka consumer does) also lands on blocked, not executed.
      const reconciled = await processOutcomeMessage({
        topic: config.kafka.recoveryOutcomesTopic,
        partition: 0,
        message: { value: Buffer.from(JSON.stringify(result.outcomePayload), 'utf-8'), offset: '0' },
        consumer: null,
      });
      assert.strictEqual(reconciled.success, true);
      const final = (await getDecisionById(result.decision.id)).decision;
      assert.strictEqual(final.status, 'blocked');
      assert.notStrictEqual((await getActionsByDecisionId(result.decision.id))[0].status, 'success');
      assert.strictEqual((await txState(tx.id)).status, 'failed');
      return gate;
    }

    it('cooldown race: another attempt claimed the cooldown after the policy read; the direct retry is refused before any claim', async () => {
      const tx = await newTx(tenant.A, { amount: 1999, failureReason: 'bank_outage' });
      await setLastAttempt(tx.id, 2); // a concurrent attempt 2 minutes ago
      const before = await txState(tx.id);

      const result = await runWithStaleRead(tx, tenant.A.customer);
      // Refused as a disabled direct retry: it never reaches the cooldown claim, so the earlier stamp
      // is left exactly as it was (checked by assertRejectedConsistently).
      const gate = await assertRejectedConsistently(result, tx, RULE_IDS.DIRECT_RETRY_DISABLED, before, tenant.A);
      assert.strictEqual(gate.nextEligibleAt, null);
      assert.match(gate.reason, /Direct automated payment retry is disabled/);
    });

    it('kill-switch race: the merchant paused recovery after the policy read', async () => {
      const tx = await newTx(tenant.A, { amount: 1999, failureReason: 'bank_outage' });
      const before = await txState(tx.id);
      await pool.query('UPDATE merchants SET recovery_paused = true WHERE id = $1', [tenant.A.merchant.id]);
      try {
        const result = await runWithStaleRead(tx, tenant.A.customer);
        const gate = await assertRejectedConsistently(result, tx, RULE_IDS.MERCHANT_KILL_SWITCH, before, tenant.A);
        assert.match(gate.reason, /paused/);
        assert.strictEqual(before.last_recovery_attempt_at, null);
      } finally {
        await pool.query('UPDATE merchants SET recovery_paused = false WHERE id = $1', [tenant.A.merchant.id]);
      }
    });

    it('without a race the policy allows the direct retry, and execution records it as blocked (never recovered)', async () => {
      const tx = await newTx(tenant.A, { amount: 1999, failureReason: 'bank_outage' });
      const before = await txState(tx.id);
      const result = await RecoveryOrchestrator.orchestrateRecovery({ transaction: tx, customer: tenant.A.customer });
      const gate = await assertRejectedConsistently(result, tx, RULE_IDS.DIRECT_RETRY_DISABLED, before, tenant.A);
      assert.match(gate.reason, /signed recovery link and verified Razorpay webhook/);
      assert.strictEqual(result.outcomePayload.recoveredAmount, 0, 'no recovered revenue');
      assert.strictEqual(result.executionResult.success, false);
      assert.strictEqual((await txState(tx.id)).last_recovery_attempt_at, null, 'the refused retry claimed no cooldown');
    });
  });

  // ---------------------------------------------------------------------------
  // P0 payment safety: a direct automated retry can never fake a successful payment. Only a verified
  // Razorpay webhook (recovery link + Checkout) marks a payment recovered.
  describe('D. Direct automated payment retry is disabled', () => {
    const state = async (id) => (await pool.query(
      'SELECT status, attempt_count, last_recovery_attempt_at FROM transactions WHERE id = $1', [id]
    )).rows[0];

    function assertRefused(res) {
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.blocked, true);
      assert.strictEqual(res.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
      assert.strictEqual(res.reason, DIRECT_RETRY_DISABLED_REASON);
      assert.notStrictEqual(res.status, 'recovered');
      assert.ok(!res.gatewayResponse, 'no gateway response is invented');
    }
    function assertToolRefused(res) {
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.blocked, true);
      assert.strictEqual(res.output.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
      assert.strictEqual(res.output.reason, DIRECT_RETRY_DISABLED_REASON);
      assert.notStrictEqual(res.output.status, 'recovered');
    }
    async function assertUntouched(tx) {
      // Status, attempt counter and cooldown stamp exactly as seeded: no update, no attempt, no claim.
      assert.deepStrictEqual(await state(tx.id), { status: 'failed', attempt_count: 1, last_recovery_attempt_at: null });
    }

    // Runs fn with the given Razorpay key configuration (process env and loaded config), then restores it.
    async function withRazorpayKeys(keys, fn) {
      const saved = { env: { id: process.env.RAZORPAY_KEY_ID, secret: process.env.RAZORPAY_KEY_SECRET }, cfg: { ...config.razorpay } };
      const set = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
      try {
        set('RAZORPAY_KEY_ID', keys.keyId);
        set('RAZORPAY_KEY_SECRET', keys.keySecret);
        config.razorpay.keyId = keys.keyId || '';
        config.razorpay.keySecret = keys.keySecret || '';
        return await fn();
      } finally {
        set('RAZORPAY_KEY_ID', saved.env.id);
        set('RAZORPAY_KEY_SECRET', saved.env.secret);
        Object.assign(config.razorpay, saved.cfg);
      }
    }

    it('a configured rzp_test_ key cannot make attempt_recovery report a successful payment', async () => {
      const tx = await newTx(tenant.A, { amount: 1999 });
      await withRazorpayKeys({ keyId: `rzp_test_${'Unit'}${uniq()}`, keySecret: `unit_secret_${uniq()}` }, async () => {
        assertRefused(await executeAttemptRecovery({ transactionId: tx.id, amount: 1999, currency: 'INR' }));
        assertToolRefused(await executeTool('attempt_recovery', { transactionId: tx.id, amount: 1999, currency: 'INR' }));
      });
      await assertUntouched(tx);
    });

    it('missing Razorpay keys cannot trigger a mock payment success', async () => {
      const tx = await newTx(tenant.A, { amount: 1999 });
      await withRazorpayKeys({ keyId: undefined, keySecret: undefined }, async () => {
        assertRefused(await executeAttemptRecovery({ transactionId: tx.id }));
        assertToolRefused(await executeTool('attempt_recovery', { transactionId: tx.id }));
      });
      await withRazorpayKeys({ keyId: 'rzp_test_placeholder_key', keySecret: 'rzp_test_placeholder_secret' }, async () => {
        assertToolRefused(await executeTool('attempt_recovery', { transactionId: tx.id }));
      });
      await assertUntouched(tx);
    });

    it('forceMockSuccess cannot bypass the guard, from a direct call, the tool executor or a reviewer approval', async () => {
      const tx = await newTx(tenant.A, { amount: 1999 });
      for (const forceMockSuccess of [true, false, 'true', 1]) {
        assertRefused(await executeAttemptRecovery({ transactionId: tx.id, forceMockSuccess }));
        assertToolRefused(await executeTool('attempt_recovery', { transactionId: tx.id, forceMockSuccess }));
      }
      await assertUntouched(tx);

      const decision = await pendingAttemptCase(tx, { forceMockSuccess: true });
      const res = await approve(tenant.A.reviewer, decision.id);
      assert.strictEqual(res.status, 409, JSON.stringify(res.data));
      assert.strictEqual(res.data.code, 'DIRECT_RETRY_DISABLED');
      assert.strictEqual((await getDecisionById(decision.id)).decision.status, 'pending_review');
      const acts = await getActionsByDecisionId(decision.id);
      assert.deepStrictEqual(acts.map((a) => [a.status, a.result.ruleId]), [['skipped', RULE_IDS.DIRECT_RETRY_DISABLED]]);
      await assertUntouched(tx);
    });

    it('a direct retry neither updates the payment nor uses up a payment-attempt slot', async () => {
      const tx = await newTx(tenant.A, { amount: 1999 });
      // Many refused retries in a row: none of them claims the cooldown, so none blocks a later one
      // as "cooldown active" and the payment record is never written.
      const results = await Promise.all(Array.from({ length: 5 }, () => executeTool('attempt_recovery', { transactionId: tx.id })));
      results.forEach(assertToolRefused);
      const controls = await loadRecoveryControls(tx.id);
      assert.strictEqual(controls.cooldown.lastAttemptAt, null);
      assert.strictEqual(controls.cooldown.active, false);
      await assertUntouched(tx);
      // The cooldown machinery itself is intact: an explicit claim still works exactly once.
      assert.strictEqual((await claimRecoveryAttempt(tx.id, COOLDOWN_MIN)).claimed, true);
      assert.strictEqual((await claimRecoveryAttempt(tx.id, COOLDOWN_MIN)).claimed, false);
    });

    it('a refused direct retry is recorded by the orchestrator as blocked, with its own rule, and no recovered revenue', async () => {
      const tx = await newTx(tenant.A, { amount: 1999, failureReason: 'bank_outage' });
      const result = await RecoveryOrchestrator.orchestrateRecovery({ transaction: tx, customer: tenant.A.customer });
      assert.strictEqual(result.policyResult.decision, 'ALLOW');
      assert.strictEqual(result.executionResult.blocked, true);
      assert.strictEqual(result.outcomeStatus, 'blocked');
      assert.strictEqual(result.outcomePayload.outcome, 'blocked');
      assert.strictEqual(result.outcomePayload.recoveredAmount, 0);
      assert.strictEqual(result.outcomePayload.details.toolOutput.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
      const row = (await getDecisionById(result.decision.id)).decision;
      assert.strictEqual(row.status, 'blocked');
      assert.strictEqual(row.agentAnalystResponse.executionGate.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
      const msgs = (await getRecentMessages(500, { merchantId: tenant.A.merchant.id })).filter((m) => m.transactionId === tx.id);
      assert.ok(msgs.some((m) => m.eventTaken === 'recovery_blocked' && m.details?.primaryRuleId === RULE_IDS.DIRECT_RETRY_DISABLED));
      assert.ok(!msgs.some((m) => m.eventTaken === 'action_executed'));
      await assertUntouched(tx);
    });

    it('a settled payment is still reported as settled, and a paused merchant as paused (read-only checks, nothing claimed)', async () => {
      const settled = await newTx(tenant.A, { amount: 1999 });
      await pool.query("UPDATE transactions SET status = 'recovered' WHERE id = $1", [settled.id]);
      const res = await executeTool('attempt_recovery', { transactionId: settled.id });
      assert.strictEqual(res.blocked, true);
      assert.strictEqual(res.output.alreadySettled, true);
      assert.strictEqual(res.output.ruleId, RULE_IDS.TERMINAL_STATE_RECOVERED);

      const tx = await newTx(tenant.B, { amount: 1999 });
      await pool.query('UPDATE merchants SET recovery_paused = true WHERE id = $1', [tenant.B.merchant.id]);
      try {
        const paused = await executeTool('attempt_recovery', { transactionId: tx.id });
        assert.strictEqual(paused.output.ruleId, RULE_IDS.MERCHANT_KILL_SWITCH);
      } finally {
        await pool.query('UPDATE merchants SET recovery_paused = false WHERE id = $1', [tenant.B.merchant.id]);
      }
      // Merchant A (not paused) is still refused as disabled, never as B's pause.
      const txA = await newTx(tenant.A, { amount: 1999 });
      assert.strictEqual((await executeTool('attempt_recovery', { transactionId: txA.id })).output.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
      await assertUntouched(tx);
      await assertUntouched(txA);
    });
  });
});

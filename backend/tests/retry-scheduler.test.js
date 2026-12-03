/**
 * Feature #19: delayed retry scheduler.
 *
 * Runs against the real PostgreSQL schema (migration 0003). Every worker here is scoped to a test
 * merchant, so it never touches other jobs, and outcome publishing is captured in memory.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { pool, closeDatabasePool } from '../db/index.js';
import { findOrCreateCustomer } from '../db/queries/customers.queries.js';
import { createTransaction } from '../db/queries/transactions.queries.js';
import { createDecision, getDecisionById } from '../db/queries/decisions.queries.js';
import { createAction } from '../db/queries/actions.queries.js';
import { claimDueRetries } from '../db/queries/scheduled-retries.queries.js';
import { executeTool } from '../services/tools/index.js';
import { RecoveryOrchestrator } from '../services/recovery/index.js';
import { RetrySchedulerWorker } from '../services/scheduler/retry-scheduler.worker.js';
import { RULE_IDS } from '../services/policy/index.js';
import { processOutcomeMessage } from '../kafka/consumers/outcome.consumer.js';
import { config, isRetrySchedulerEnabled } from '../services/config/index.js';
import { disconnectRedis } from '../redis/redis.client.js';
import { disconnectKafka } from '../kafka/kafka.client.js';
import { createTestMerchant } from './helpers/auth-fixtures.js';

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uniq = () => crypto.randomBytes(4).toString('hex');

describe('Feature #19: delayed retry scheduler', () => {
  let merchant;
  let customer;
  const published = [];

  const worker = (id, settings = {}, deps = {}) => new RetrySchedulerWorker({
    workerId: `${id}-${uniq()}`,
    publishOutcome: async (payload) => { published.push(payload); },
    settings: { merchantId: merchant.id, batchSize: 50, leaseSeconds: 120, maxAttempts: 3, retryBackoffSeconds: 30, ...settings },
    ...deps,
  });

  /**
   * A case whose policy allowed schedule_retry, scheduled through the real tool path (executeTool ->
   * execution gate -> schedule_retry -> job row). Scheduled 1 hour out; tests make it due on purpose.
   */
  async function scheduleRetry({ amount = 1999, failureReason = 'bank_outage', attemptCount = 1 } = {}) {
    const tx = await createTransaction({
      merchantId: merchant.id, customerId: customer.id, amount, currency: 'INR',
      paymentMethod: 'card', status: 'failed', failureReason, attemptCount,
    });
    const decision = await createDecision({
      transactionId: tx.id, recommendedAction: 'schedule_retry', guardrailResult: 'ALLOW', status: 'executed',
      reasoning: 'Seeded schedule_retry case', mlScore: 0.8, agentAnalystResponse: {},
    });
    const action = await createAction({ decisionId: decision.id, toolName: 'schedule_retry', toolParams: { transactionId: tx.id }, status: 'pending' });
    const res = await executeTool('schedule_retry', {
      transactionId: tx.id, actionId: action.id, retryAt: new Date(Date.now() + 3600 * 1000).toISOString(), reason: 'test',
    });
    assert.strictEqual(res.success, true, JSON.stringify(res));
    return { tx, decision, jobId: action.id };
  }

  const makeDue = (jobId) => pool.query("UPDATE actions SET scheduled_for = now() - interval '1 second' WHERE id = $1", [jobId]);
  const job = async (jobId) => (await pool.query('SELECT * FROM actions WHERE id = $1', [jobId])).rows[0];
  const txState = async (id) => (await pool.query('SELECT status, attempt_count, last_recovery_attempt_at FROM transactions WHERE id = $1', [id])).rows[0];
  const retryDecisions = async (jobId) => (await pool.query(
    "SELECT id, status, guardrail_result, agent_analyst_response FROM decisions WHERE agent_analyst_response -> 'lineage' ->> 'scheduledRetryJobId' = $1 ORDER BY created_at",
    [jobId]
  )).rows;
  const assertNoAttempt = async (tx) => {
    const now = await txState(tx.id);
    assert.strictEqual(now.status, 'failed');
    assert.strictEqual(now.attempt_count, tx.attemptCount);
    assert.strictEqual(now.last_recovery_attempt_at, null);
  };

  before(async () => {
    merchant = await createTestMerchant('Scheduler');
    customer = await findOrCreateCustomer({ merchantId: merchant.id, name: `Scheduler ${uniq()}`, email: `scheduler.${uniq()}@example.com` });
  });

  after(async () => {
    await pool.query('UPDATE merchants SET recovery_paused = false WHERE id = $1', [merchant.id]).catch(() => {});
    // Some tests deliberately leave a job scheduled in the future (after verifying it). Cancel only
    // this file's own jobs: skipped, never deleted, so the audit trail stays intact.
    await pool.query(
      `UPDATE actions a
          SET job_status = 'skipped', job_finished_at = now(), job_locked_by = NULL, job_locked_at = NULL,
              job_result = COALESCE(a.job_result, '{}'::jsonb) || jsonb_build_object(
                'cancelled', true, 'reason', 'Test cleanup: created by retry-scheduler.test.js.',
                'cancelledBy', 'test cleanup', 'cancelledAt', now())
         FROM decisions d JOIN transactions t ON t.id = d.transaction_id
        WHERE d.id = a.decision_id AND a.job_status = 'scheduled' AND t.merchant_id = $1`,
      [merchant.id]
    ).catch(() => {});
    await disconnectKafka().catch(() => {});
    await disconnectRedis();
    await closeDatabasePool();
  });

  it('schedule_retry creates a durable UTC job row', async () => {
    const { jobId } = await scheduleRetry();
    const row = await job(jobId);
    assert.strictEqual(row.job_status, 'scheduled');
    assert.strictEqual(row.job_attempts, 0);
    assert.ok(row.scheduled_for instanceof Date && row.scheduled_for > new Date());
    assert.ok(row.job_result.scheduledAt && row.job_result.dueAt);
    assert.match(row.job_result.dueAt, /Z$/, 'stored as UTC');
  });

  it('does not run before its scheduled time', async () => {
    const { tx, jobId } = await scheduleRetry();
    const run = await worker('early').runOnce();
    assert.strictEqual(run.results.find((r) => r.jobId === jobId), undefined);
    assert.strictEqual((await job(jobId)).job_status, 'scheduled');
    await assertNoAttempt(tx);
  });

  it('runs through the orchestrator when due; the direct retry is refused, so it can never mark the payment recovered', async () => {
    const { tx, decision, jobId } = await scheduleRetry();
    await makeDue(jobId);
    const run = await worker('due').runOnce();
    const r = run.results.find((x) => x.jobId === jobId);
    assert.strictEqual(r.status, 'blocked', JSON.stringify(r));
    assert.strictEqual(r.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);

    const row = await job(jobId);
    assert.strictEqual(row.job_status, 'blocked');
    assert.ok(row.job_finished_at);
    assert.ok(row.job_result.dueAt && row.job_result.startedAt && row.job_result.scheduledAt);
    assert.strictEqual(row.job_result.policyDecision, 'ALLOW');
    assert.strictEqual(row.job_result.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
    assert.match(row.job_result.reason, /Direct automated payment retry is disabled/);
    assert.strictEqual(row.job_result.outcomePublished, true);

    // A new decision, made by the normal pipeline, linked to the job and the original case.
    const [retry] = await retryDecisions(jobId);
    assert.strictEqual(retry.id, row.job_result.retryDecisionId);
    assert.strictEqual(retry.status, 'blocked');
    assert.strictEqual(retry.agent_analyst_response.agent2.proposedAction, 'attempt_recovery');
    assert.strictEqual(retry.agent_analyst_response.lineage.scheduledRetryOriginalCaseId, decision.id);
    assert.ok(retry.agent_analyst_response.policy.appliedRules.length > 0);
    assert.strictEqual(retry.agent_analyst_response.executionGate.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);

    // The original failed payment is preserved: no status change, no attempt, no cooldown claim.
    await assertNoAttempt(tx);
    const payload = published.find((p) => p.caseId === retry.id);
    assert.strictEqual(payload.outcome, 'blocked');
    assert.strictEqual(payload.recoveredAmount, 0);

    // Kafka reconciliation of that outcome keeps it blocked and the payment failed.
    await processOutcomeMessage({ topic: config.kafka.recoveryOutcomesTopic, partition: 0, message: { value: Buffer.from(JSON.stringify(payload)), offset: '0' }, consumer: null });
    assert.strictEqual((await getDecisionById(retry.id)).decision.status, 'blocked');
    await assertNoAttempt(tx);
  });

  it('survives a restart: a brand-new worker process picks up the job', async () => {
    // Scheduled while "this" process is up; picked up by a process that starts afterwards.
    const { tx, jobId } = await scheduleRetry();
    const script = `
      const { RetrySchedulerWorker } = await import('./services/scheduler/retry-scheduler.worker.js');
      const { pool, closeDatabasePool } = await import('./db/index.js');
      const { disconnectRedis } = await import('./redis/redis.client.js');
      // Made due only now, right before the claim, so no other running worker can take it first.
      await pool.query("UPDATE actions SET scheduled_for = now() - interval '1 second' WHERE id = $1", [${JSON.stringify(jobId)}]);
      const w = new RetrySchedulerWorker({ workerId: 'restarted', publishOutcome: async () => {}, settings: { merchantId: ${JSON.stringify(merchant.id)} } });
      const run = await w.runOnce();
      console.log(JSON.stringify(run.results.map((r) => ({ jobId: r.jobId, status: r.status }))));
      await disconnectRedis(); await closeDatabasePool(); process.exit(0);`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: BACKEND_DIR, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' } });
    const results = JSON.parse(out.trim().split('\n').pop());
    assert.deepStrictEqual(results.find((r) => r.jobId === jobId), { jobId, status: 'blocked' });
    assert.strictEqual((await job(jobId)).job_result.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
    await assertNoAttempt(tx);
  });

  it('two workers never run the same job twice', async () => {
    const jobs = [await scheduleRetry(), await scheduleRetry(), await scheduleRetry()];
    for (const j of jobs) await makeDue(j.jobId);
    const [a, b] = await Promise.all([worker('A').runOnce(), worker('B').runOnce()]);
    const handled = [...a.results, ...b.results].filter((r) => jobs.some((j) => j.jobId === r.jobId));
    assert.strictEqual(handled.length, 3, 'each job claimed exactly once');
    assert.strictEqual(new Set(handled.map((r) => r.jobId)).size, 3);
    for (const j of jobs) {
      assert.strictEqual((await retryDecisions(j.jobId)).length, 1);
      assert.strictEqual((await job(j.jobId)).job_status, 'blocked');
      await assertNoAttempt(j.tx);
    }
  });

  it('the merchant kill switch blocks a due retry', async () => {
    const { tx, jobId } = await scheduleRetry();
    await makeDue(jobId);
    await pool.query('UPDATE merchants SET recovery_paused = true WHERE id = $1', [merchant.id]);
    try {
      const r = (await worker('paused').runOnce()).results.find((x) => x.jobId === jobId);
      assert.strictEqual(r.status, 'blocked');
      const row = await job(jobId);
      assert.strictEqual(row.job_status, 'blocked');
      assert.strictEqual(row.job_result.ruleId, RULE_IDS.MERCHANT_KILL_SWITCH);
      assert.match(row.job_result.reason, /paused/);
      const [retry] = await retryDecisions(jobId);
      assert.strictEqual(retry.status, 'blocked');
      await assertNoAttempt(tx);

      // Kafka reconciliation of that outcome keeps it blocked.
      const payload = published.find((p) => p.caseId === retry.id);
      assert.strictEqual(payload.outcome, 'blocked');
      await processOutcomeMessage({ topic: config.kafka.recoveryOutcomesTopic, partition: 0, message: { value: Buffer.from(JSON.stringify(payload)), offset: '0' }, consumer: null });
      assert.strictEqual((await getDecisionById(retry.id)).decision.status, 'blocked');
      await assertNoAttempt(tx);
    } finally {
      await pool.query('UPDATE merchants SET recovery_paused = false WHERE id = $1', [merchant.id]);
    }
  });

  it('the retry cooldown defers a due retry, then it is re-evaluated once the cooldown is over', async () => {
    const { tx, jobId } = await scheduleRetry();
    await pool.query("UPDATE transactions SET last_recovery_attempt_at = now() - interval '2 minutes' WHERE id = $1", [tx.id]);
    await makeDue(jobId);

    const r = (await worker('cool').runOnce()).results.find((x) => x.jobId === jobId);
    assert.strictEqual(r.status, 'scheduled', JSON.stringify(r));
    assert.strictEqual(r.ruleId, RULE_IDS.RETRY_COOLDOWN);
    const row = await job(jobId);
    assert.strictEqual(row.job_status, 'scheduled');
    assert.strictEqual(row.job_result.cooldownDeferrals, 1);
    const eligible = new Date(row.job_result.lastDeferral.nextEligibleAt);
    assert.ok(row.scheduled_for > eligible, 'requeued for after the cooldown ends');
    const [blocked] = await retryDecisions(jobId);
    assert.strictEqual(blocked.status, 'blocked');
    assert.strictEqual(blocked.agent_analyst_response.policy.primaryRuleId, RULE_IDS.RETRY_COOLDOWN);
    const mid = await txState(tx.id);
    assert.strictEqual(mid.status, 'failed');
    assert.strictEqual(mid.attempt_count, tx.attemptCount);

    // Cooldown over: the job goes through the policy again, which allows it; execution then refuses
    // the direct retry, without touching the payment or the earlier cooldown stamp.
    await pool.query("UPDATE transactions SET last_recovery_attempt_at = now() - interval '16 minutes' WHERE id = $1", [tx.id]);
    const stamp = (await txState(tx.id)).last_recovery_attempt_at;
    await makeDue(jobId);
    const r2 = (await worker('cool2').runOnce()).results.find((x) => x.jobId === jobId);
    assert.strictEqual(r2.status, 'blocked', JSON.stringify(r2));
    assert.strictEqual(r2.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
    assert.strictEqual((await retryDecisions(jobId)).length, 2);
    const after = await txState(tx.id);
    assert.strictEqual(after.status, 'failed');
    assert.strictEqual(after.attempt_count, tx.attemptCount);
    assert.strictEqual(String(after.last_recovery_attempt_at), String(stamp), 'no new cooldown claim');
  });

  it('the cooldown deferral is bounded: past the limit the retry is blocked', async () => {
    const { tx, jobId } = await scheduleRetry();
    await pool.query("UPDATE transactions SET last_recovery_attempt_at = now() - interval '2 minutes' WHERE id = $1", [tx.id]);
    await makeDue(jobId);
    const r = (await worker('cool-max', { maxCooldownDeferrals: 0 }).runOnce()).results.find((x) => x.jobId === jobId);
    assert.strictEqual(r.status, 'blocked');
    assert.strictEqual((await job(jobId)).job_result.ruleId, RULE_IDS.RETRY_COOLDOWN);
    assert.strictEqual((await txState(tx.id)).attempt_count, tx.attemptCount);
  });

  it('never retries a payment that is already recovered', async () => {
    const { tx, jobId } = await scheduleRetry();
    await pool.query("UPDATE transactions SET status = 'recovered' WHERE id = $1", [tx.id]);
    await makeDue(jobId);
    const r = (await worker('recovered').runOnce()).results.find((x) => x.jobId === jobId);
    assert.strictEqual(r.status, 'skipped');
    assert.match((await job(jobId)).job_result.reason, /already recovered/);
    assert.strictEqual((await retryDecisions(jobId)).length, 0, 'no pipeline run, no decision');
    const after = await txState(tx.id);
    assert.strictEqual(after.attempt_count, tx.attemptCount);
    assert.strictEqual(after.last_recovery_attempt_at, null);
  });

  it('keeps the retry cap: a payment at the cap is held for human review, not retried', async () => {
    const { tx, jobId } = await scheduleRetry({ attemptCount: config.guardrails.maxAutoRetries });
    await makeDue(jobId);
    const r = (await worker('cap').runOnce()).results.find((x) => x.jobId === jobId);
    assert.strictEqual(r.status, 'blocked');
    assert.strictEqual(r.policyDecision, 'REQUIRE_APPROVAL');
    assert.strictEqual((await job(jobId)).job_result.ruleId, RULE_IDS.MAX_RETRIES_EXCEEDED);
    const [retry] = await retryDecisions(jobId);
    assert.strictEqual(retry.status, 'pending_review');
    await assertNoAttempt(tx);
  });

  it('keeps the amount ceiling: a large payment is held for human review, not retried', async () => {
    const { tx, jobId } = await scheduleRetry({ amount: config.guardrails.maxAutoApprovalAmount + 10000 });
    await makeDue(jobId);
    const r = (await worker('ceiling').runOnce()).results.find((x) => x.jobId === jobId);
    assert.strictEqual(r.status, 'blocked');
    assert.strictEqual((await job(jobId)).job_result.ruleId, RULE_IDS.MAX_AMOUNT_CEILING);
    await assertNoAttempt(tx);
  });

  it('recovers a job from a crashed worker and runs it once', async () => {
    const { tx, jobId } = await scheduleRetry();
    await makeDue(jobId);
    // A worker claims the job and dies without finishing it.
    const claimed = await claimDueRetries('crashed-worker', 50, merchant.id);
    assert.ok(claimed.some((c) => c.id === jobId));
    assert.strictEqual((await job(jobId)).job_status, 'processing');
    // Not stale yet: another worker leaves it alone.
    assert.strictEqual((await worker('patient').runOnce()).results.find((x) => x.jobId === jobId), undefined);

    await pool.query("UPDATE actions SET job_locked_at = now() - interval '10 minutes' WHERE id = $1", [jobId]);
    const run = await worker('rescuer', { leaseSeconds: 60 }).runOnce();
    assert.ok(run.recovered.some((x) => x.id === jobId));
    assert.strictEqual(run.results.find((x) => x.jobId === jobId).status, 'blocked');
    assert.strictEqual((await job(jobId)).job_attempts, 2);
    assert.strictEqual((await retryDecisions(jobId)).length, 1);
    await assertNoAttempt(tx);
  });

  it('a crash after the pipeline ran never runs the pipeline (or a payment attempt) again', async () => {
    const { tx, decision, jobId } = await scheduleRetry();
    await makeDue(jobId);
    await claimDueRetries('crashed-mid-run', 50, merchant.id);
    // The crashed worker had already run the pipeline (and the refused retry) for this job.
    const fresh = (await pool.query('SELECT * FROM transactions WHERE id = $1', [tx.id])).rows[0];
    await RecoveryOrchestrator.orchestrateRecovery({
      transaction: { ...tx, status: fresh.status, attemptCount: fresh.attempt_count },
      customer,
      options: {
        scheduledRetry: { jobId, runKey: `${jobId}:0`, originalDecisionId: decision.id, dueAt: new Date().toISOString() },
        agent2Proposal: { proposedAction: 'attempt_recovery', parameters: {}, rationale: 'crashed run' },
        agent1Analysis: { recommendation: 'attempt_recovery', rationale: 'crashed run' },
      },
    });
    await assertNoAttempt(tx);

    await pool.query("UPDATE actions SET job_locked_at = now() - interval '10 minutes' WHERE id = $1", [jobId]);
    const r = (await worker('rescuer2', { leaseSeconds: 60 }).runOnce()).results.find((x) => x.jobId === jobId);
    assert.strictEqual(r.status, 'blocked');
    const row = await job(jobId);
    assert.strictEqual(row.job_result.recoveredFromInterruptedRun, true);
    assert.strictEqual(row.job_result.ruleId, RULE_IDS.DIRECT_RETRY_DISABLED);
    assert.strictEqual((await retryDecisions(jobId)).length, 1, 'pipeline not run again');
    await assertNoAttempt(tx);
  });

  it('retries transient errors with backoff and gives up after the attempt limit', async () => {
    const { tx, jobId } = await scheduleRetry();
    await makeDue(jobId);
    let calls = 0;
    const failing = { orchestrateRecovery: async () => { calls += 1; throw new Error('connection terminated unexpectedly'); } };
    const w = worker('flaky', { maxAttempts: 2, retryBackoffSeconds: 0 }, { orchestrator: failing });

    const first = (await w.runOnce()).results.find((x) => x.jobId === jobId);
    assert.strictEqual(first.status, 'scheduled');
    assert.match((await job(jobId)).job_last_error, /connection terminated/);

    const second = (await w.runOnce()).results.find((x) => x.jobId === jobId);
    assert.strictEqual(second.status, 'failed');
    const third = (await w.runOnce()).results.find((x) => x.jobId === jobId);
    assert.strictEqual(third, undefined, 'a failed job is never picked up again');
    assert.strictEqual(calls, 2);
    assert.strictEqual((await job(jobId)).job_status, 'failed');
    await assertNoAttempt(tx);
  });

  it('keeps the outcome when Kafka is down and publishes it later', async () => {
    const { tx, jobId } = await scheduleRetry();
    await makeDue(jobId);
    const down = worker('kafka-down', {}, { publishOutcome: async () => { throw new Error('KafkaJSConnectionError: broker unavailable'); } });
    const r = (await down.runOnce()).results.find((x) => x.jobId === jobId);
    assert.strictEqual(r.status, 'blocked');
    let row = await job(jobId);
    assert.strictEqual(row.job_result.outcomePublished, false);
    assert.strictEqual(row.job_result.publishAttempts, 1);

    const sent = [];
    const up = worker('kafka-up', {}, { publishOutcome: async (p) => { sent.push(p); } });
    const run = await up.runOnce();
    assert.ok(run.republished >= 1);
    row = await job(jobId);
    assert.strictEqual(row.job_result.outcomePublished, true);
    assert.ok(sent.some((p) => p.caseId === row.job_result.retryDecisionId));

    // Reconciling the blocked retry's outcome keeps the case blocked and the payment failed.
    const payload = sent.find((p) => p.caseId === row.job_result.retryDecisionId);
    assert.strictEqual(payload.outcome, 'blocked');
    await processOutcomeMessage({ topic: config.kafka.recoveryOutcomesTopic, partition: 0, message: { value: Buffer.from(JSON.stringify(payload)), offset: '0' }, consumer: null });
    assert.strictEqual((await getDecisionById(payload.caseId)).decision.status, 'blocked');
    await assertNoAttempt(tx);
  });

  describe('enabled only by an explicit RETRY_SCHEDULER_ENABLED=true', () => {
    it('isRetrySchedulerEnabled: true only for "true"; missing, false and invalid values keep it off', () => {
      for (const value of [undefined, null, '', ' ', 'false', 'FALSE', '0', '1', 'yes', 'on', 'enabled', 'truthy', true]) {
        assert.strictEqual(isRetrySchedulerEnabled(value), false, JSON.stringify(value));
      }
      for (const value of ['true', 'TRUE', 'True', ' true ']) {
        assert.strictEqual(isRetrySchedulerEnabled(value), true, JSON.stringify(value));
      }
    });

    it('defaults to disabled in every NODE_ENV, and is enabled only by RETRY_SCHEDULER_ENABLED=true', () => {
      // A fresh process per case, started outside backend/ so no .env file supplies a value.
      const configUrl = pathToFileURL(path.join(BACKEND_DIR, 'services', 'config', 'index.js')).href;
      const enabledWith = (vars) => {
        const env = { ...process.env, ...vars };
        for (const [k, v] of Object.entries(vars)) if (v === undefined) delete env[k];
        const out = execFileSync(process.execPath, ['--input-type=module', '-e',
          `const { config } = await import(${JSON.stringify(configUrl)}); console.log(JSON.stringify(config.retryScheduler.enabled));`],
        { cwd: os.tmpdir(), encoding: 'utf8', env });
        return JSON.parse(out.trim().split('\n').pop());
      };
      for (const NODE_ENV of ['production', 'development', 'test']) {
        assert.strictEqual(enabledWith({ NODE_ENV, RETRY_SCHEDULER_ENABLED: undefined }), false, `${NODE_ENV}: missing`);
        assert.strictEqual(enabledWith({ NODE_ENV, RETRY_SCHEDULER_ENABLED: 'false' }), false, `${NODE_ENV}: false`);
        assert.strictEqual(enabledWith({ NODE_ENV, RETRY_SCHEDULER_ENABLED: 'yes' }), false, `${NODE_ENV}: invalid`);
        assert.strictEqual(enabledWith({ NODE_ENV, RETRY_SCHEDULER_ENABLED: 'true' }), true, `${NODE_ENV}: true`);
      }
    });

    it('the worker still runs when instantiated explicitly, whatever the configured flag', async () => {
      const { tx, jobId } = await scheduleRetry();
      await makeDue(jobId);
      const r = (await worker('explicit').runOnce()).results.find((x) => x.jobId === jobId);
      assert.strictEqual(r.status, 'blocked');
      await assertNoAttempt(tx);
    });
  });
});

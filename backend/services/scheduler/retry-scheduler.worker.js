/**
 * Delayed retry scheduler worker (feature #19).
 *
 * Executes `schedule_retry` jobs when they fall due. Jobs are durable rows in `actions` (see
 * db/queries/scheduled-retries.queries.js); the polling timer below only decides *when to look*, so
 * nothing is lost on restart.
 *
 * Each due job:
 *  1. is claimed atomically (FOR UPDATE SKIP LOCKED + lease), so several workers can run safely;
 *  2. takes the existing Redis per-payment lock, then re-checks the payment;
 *  3. re-enters the normal RecoveryOrchestrator with a fixed `attempt_recovery` proposal, so the
 *     Policy Engine (kill switch, retry cooldown, retry cap, amount ceiling, confidence threshold,
 *     terminal states) and the atomic execution gate decide exactly as for any other attempt;
 *  4. records the result on the job and publishes the outcome event (retried later if Kafka is down).
 *
 * Retrying is bounded: transient errors back off and retry up to `maxAttempts`, a retry blocked only by
 * the cooldown is deferred to the cooldown's end at most `maxCooldownDeferrals` times, and policy
 * rejections are final. A scheduled retry can never schedule another retry.
 */
import os from 'os';
import crypto from 'crypto';
import { config } from '../config/index.js';
import {
  JOB_STATUSES,
  claimDueRetries,
  finishJob,
  rescheduleJob,
  recoverStaleJobs,
  findRetryDecisionForJob,
  listUnpublishedOutcomes,
  recordOutcomePublish,
} from '../../db/queries/scheduled-retries.queries.js';
import { getTransactionById, getCustomerStats } from '../../db/queries/transactions.queries.js';
import { RecoveryOrchestrator } from '../recovery/recovery.orchestrator.js';
import { publishOutcomeEvent } from '../../kafka/producer.js';
import { acquireLock, releaseLock } from '../../redis/redis.client.js';
import { ObservabilityService } from '../observability/observability.service.js';
import { logger } from '../logger/index.js';
import { POLICY_DECISIONS, RULE_IDS } from '../policy/policy.types.js';

const schedulerLogger = logger.withComponent('retry_scheduler');

// Payments a retry must never touch. The Policy Engine blocks recovered/abandoned too; checking first
// avoids even creating a decision, and also leaves escalated payments to the human who owns them.
const NOT_RETRYABLE = new Set(['recovered', 'abandoned', 'escalated']);

const iso = (value) => (value ? new Date(value).toISOString() : null);

export class RetrySchedulerWorker {
  /**
   * @param {Object} [deps]
   * @param {string} [deps.workerId]
   * @param {Object} [deps.orchestrator]   defaults to RecoveryOrchestrator (injectable for tests)
   * @param {Function} [deps.publishOutcome] defaults to publishOutcomeEvent (injectable for tests)
   * @param {Object} [deps.settings]       overrides config.retryScheduler
   */
  constructor({ workerId, orchestrator = RecoveryOrchestrator, publishOutcome = publishOutcomeEvent, settings = {} } = {}) {
    this.workerId = workerId || `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
    this.orchestrator = orchestrator;
    this.publishOutcome = publishOutcome;
    this.settings = { ...config.retryScheduler, ...settings };
    this.timer = null;
    this.running = null;
  }

  start() {
    if (this.timer) return;
    schedulerLogger.info('retry_scheduler_started', { workerId: this.workerId, pollIntervalMs: this.settings.pollIntervalMs });
    const tick = () => {
      if (this.running) return; // never overlap ticks in one process
      this.running = this.runOnce()
        .catch((err) => schedulerLogger.error('retry_scheduler_tick_failed', { workerId: this.workerId, error: err.message }))
        .finally(() => { this.running = null; });
    };
    this.timer = setInterval(tick, this.settings.pollIntervalMs);
    if (this.timer.unref) this.timer.unref();
    tick();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.running) await this.running;
  }

  /**
   * One polling pass: recover stale leases, process due jobs, retry unpublished outcomes.
   */
  async runOnce() {
    const s = this.settings;
    const scope = s.merchantId || null; // optional: restrict this worker to one merchant's jobs
    const recovered = await recoverStaleJobs(s.leaseSeconds, s.maxAttempts, scope);
    if (recovered.length) {
      schedulerLogger.warn('retry_scheduler_recovered_stale_jobs', { workerId: this.workerId, jobs: recovered });
    }

    const jobs = await claimDueRetries(this.workerId, s.batchSize, scope);
    const results = [];
    for (const job of jobs) {
      results.push(await this.processJob(job));
    }

    // Jobs finished in this tick already tried to publish; retry those on a later tick.
    const republished = await this.republishPendingOutcomes(new Set(jobs.map((j) => j.id)));
    return { workerId: this.workerId, recovered, claimed: jobs.length, results, republished };
  }

  async processJob(job) {
    const s = this.settings;
    const deferrals = Number(job.job_result?.cooldownDeferrals || 0);
    const base = {
      jobId: job.id,
      originalDecisionId: job.decision_id,
      transactionId: job.transaction_id,
      scheduledAt: iso(job.job_result?.scheduledAt || job.scheduled_at),
      dueAt: iso(job.scheduled_for),
      startedAt: iso(job.claimed_at),
      attempt: job.job_attempts,
      workerId: this.workerId,
    };

    // The existing Redis per-payment lock keeps two jobs for the same payment from interleaving.
    const lockKey = `lock:scheduled_retry:${job.transaction_id}`;
    if (!(await acquireLock(lockKey, s.leaseSeconds))) {
      await rescheduleJob(job.id, this.workerId, new Date(Date.now() + 15000).toISOString(), {
        error: 'Another scheduled retry for this payment is running; requeued.',
      });
      return { ...base, status: JOB_STATUSES.SCHEDULED, requeued: true };
    }

    try {
      // A run key that is stable across crash recovery but changes after a cooldown deferral.
      const runKey = `${job.id}:${deferrals}`;

      // 1. Crash recovery: if a previous claim already ran the pipeline, never run it (or pay) again.
      const prior = await findRetryDecisionForJob(job.id, runKey);
      if (prior) return await this.finalizeFromPriorRun(job, prior, base);

      // 2. Re-check the payment right before acting.
      const txData = await getTransactionById(job.transaction_id);
      if (!txData) {
        return await this.finish(job, JOB_STATUSES.FAILED, base, { reason: 'Payment record no longer exists.' }, 'Payment record not found');
      }
      const { transaction, customer } = txData;

      await ObservabilityService.recordLifecycleEvent({
        transactionId: transaction.id,
        caseId: job.decision_id,
        eventType: 'scheduled_retry_due',
        details: { jobId: job.id, scheduledAt: base.scheduledAt, dueAt: base.dueAt, startedAt: base.startedAt, attempt: base.attempt, workerId: this.workerId },
      });

      if (NOT_RETRYABLE.has(transaction.status)) {
        const reason = `Payment is already ${transaction.status}; the scheduled retry was not attempted.`;
        await ObservabilityService.recordLifecycleEvent({
          transactionId: transaction.id,
          caseId: job.decision_id,
          eventType: 'scheduled_retry_skipped',
          details: { jobId: job.id, reason, transactionStatus: transaction.status },
        });
        return await this.finish(job, JOB_STATUSES.SKIPPED, base, { reason, transactionStatus: transaction.status });
      }

      // 3. Re-enter the normal pipeline. ML is re-scored; the action is fixed to the retry itself, so
      //    the Policy Engine and execution gate apply every guardrail and nothing can reschedule.
      const rationale = `Scheduled retry (job ${job.id}) from case ${job.decision_id} came due at ${base.dueAt}.`;
      const customerStats = await getCustomerStats(customer.id).catch(() => ({}));
      const result = await this.orchestrator.orchestrateRecovery({
        transaction,
        customer,
        customerStats,
        eventId: crypto.randomUUID(),
        options: {
          scheduledRetry: { jobId: job.id, runKey, originalDecisionId: job.decision_id, dueAt: base.dueAt },
          agent1Analysis: {
            agentName: 'RetryScheduler',
            agentVersion: 'v1',
            recommendation: 'attempt_recovery',
            confidence: null,
            rationale,
            reasonCodes: ['SCHEDULED_RETRY_DUE'],
            playbookSources: [],
            isFallback: false,
          },
          agent2Proposal: {
            agentName: 'RetryScheduler',
            agentVersion: 'v1',
            proposedAction: 'attempt_recovery',
            parameters: {},
            confidence: null,
            rationale,
            reasonCodes: ['SCHEDULED_RETRY_DUE'],
            isFallback: false,
          },
        },
      });

      return await this.recordPipelineResult(job, base, result, deferrals);
    } catch (err) {
      return this.handleTransientError(job, base, err);
    } finally {
      await releaseLock(lockKey);
    }
  }

  async recordPipelineResult(job, base, result, deferrals) {
    const policy = result.policyResult || {};
    const exec = result.executionResult;
    const summary = {
      retryDecisionId: result.decision?.id,
      policyDecision: policy.decision,
      ruleId: policy.ruleId,
      reasons: policy.reasons,
      outcome: result.outcomeStatus,
      outcomePayload: result.outcomePayload,
      outcomePublished: false,
      publishAttempts: 0,
    };

    // Gate refusal after an ALLOW (state changed between policy read and execution).
    const gateRule = exec?.blocked ? exec.output?.ruleId : null;
    const cooldownOnly = gateRule === RULE_IDS.RETRY_COOLDOWN
      || (policy.decision === POLICY_DECISIONS.BLOCK
        && (policy.blockingRules || []).length > 0
        && policy.blockingRules.every((id) => id === RULE_IDS.RETRY_COOLDOWN));
    const nextEligibleAt = exec?.output?.nextEligibleAt || policy.nextEligibleAt || null;

    if (cooldownOnly && nextEligibleAt && deferrals < this.settings.maxCooldownDeferrals) {
      // Not a permanent rejection: wait for the cooldown to end, then go through the policy again.
      const resumeAt = new Date(new Date(nextEligibleAt).getTime() + 1000).toISOString();
      const res = await rescheduleJob(job.id, this.workerId, resumeAt, {
        error: `Deferred: retry cooldown active until ${nextEligibleAt}.`,
        result: {
          cooldownDeferrals: deferrals + 1,
          lastDeferral: { at: new Date().toISOString(), nextEligibleAt, retryDecisionId: summary.retryDecisionId },
        },
      });
      await this.publish(job.id, summary.outcomePayload, 0, { recordOnJob: false });
      if (!res) return { ...base, status: 'lease_lost' };
      return { ...base, status: JOB_STATUSES.SCHEDULED, deferredUntil: resumeAt, ruleId: RULE_IDS.RETRY_COOLDOWN, retryDecisionId: summary.retryDecisionId };
    }

    let status;
    let reason;
    if (exec && !exec.blocked && policy.decision === POLICY_DECISIONS.ALLOW) {
      status = JOB_STATUSES.EXECUTED;
      summary.executionSuccess = !!exec.success;
      summary.gatewayMessage = exec.output?.message || null;
      reason = exec.success ? 'Retry executed and the payment was captured.' : `Retry executed but the payment failed: ${exec.output?.message || exec.error || 'gateway declined'}.`;
    } else if (exec?.blocked) {
      status = JOB_STATUSES.BLOCKED;
      summary.ruleId = gateRule;
      summary.nextEligibleAt = nextEligibleAt;
      reason = exec.output?.reason || exec.error;
    } else if (policy.decision === POLICY_DECISIONS.REQUIRE_APPROVAL) {
      status = JOB_STATUSES.BLOCKED;
      reason = `Held for human review (${policy.ruleId}): ${policy.reason}`;
    } else {
      status = JOB_STATUSES.BLOCKED;
      summary.nextEligibleAt = nextEligibleAt;
      reason = cooldownOnly
        ? `Retry cooldown still active after ${deferrals} deferrals: ${policy.reason}`
        : `Blocked by policy (${policy.ruleId}): ${policy.reason}`;
    }

    const finished = await this.finish(job, status, base, { ...summary, reason });
    if (finished.status === status) {
      await this.publish(job.id, summary.outcomePayload, 0);
    }
    return { ...finished, retryDecisionId: summary.retryDecisionId, ruleId: summary.ruleId, policyDecision: policy.decision };
  }

  /**
   * A previous claim of this job already created its retry decision (the worker died afterwards).
   * Record what that run did instead of running the pipeline, and a payment attempt, again.
   */
  async finalizeFromPriorRun(job, prior, base) {
    const gate = prior.execution_gate;
    let status;
    if (gate) status = JOB_STATUSES.BLOCKED;
    else if (prior.status === 'executed' || ['success', 'failed'].includes(prior.action_status)) status = JOB_STATUSES.EXECUTED;
    else status = JOB_STATUSES.BLOCKED;

    return this.finish(job, status, base, {
      retryDecisionId: prior.id,
      policyDecision: prior.guardrail_result,
      ruleId: gate?.ruleId || prior.policy?.primaryRuleId || null,
      recoveredFromInterruptedRun: true,
      reason: 'Recovered after a worker interruption; the earlier run had already been recorded, so the pipeline was not run again.',
      outcomePublished: null,
    });
  }

  async handleTransientError(job, base, err) {
    const s = this.settings;
    schedulerLogger.error('scheduled_retry_error', { jobId: job.id, attempt: job.job_attempts, error: err.message });
    if (job.job_attempts < s.maxAttempts) {
      const backoffSec = s.retryBackoffSeconds * 2 ** (job.job_attempts - 1);
      const retryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
      await rescheduleJob(job.id, this.workerId, retryAt, { error: `Attempt ${job.job_attempts} failed: ${err.message}` }).catch(() => {});
      return { ...base, status: JOB_STATUSES.SCHEDULED, retryAt, error: err.message };
    }
    await finishJob(job.id, this.workerId, JOB_STATUSES.FAILED, {
      error: `Gave up after ${job.job_attempts} attempts: ${err.message}`,
      result: { reason: 'Repeated processing errors' },
    }).catch(() => {});
    return { ...base, status: JOB_STATUSES.FAILED, error: err.message };
  }

  async finish(job, status, base, result, error = null) {
    const row = await finishJob(job.id, this.workerId, status, {
      error,
      result: { ...result, dueAt: base.dueAt, startedAt: base.startedAt, scheduledAt: base.scheduledAt },
    });
    if (!row) {
      // Our lease was recovered by another worker meanwhile; that worker owns the job now.
      schedulerLogger.warn('scheduled_retry_lease_lost', { jobId: job.id, workerId: this.workerId });
      return { ...base, status: 'lease_lost' };
    }
    schedulerLogger.info('scheduled_retry_finished', { jobId: job.id, status, reason: result.reason });
    return { ...base, status, reason: result.reason };
  }

  /**
   * Publishes an outcome event. Failures are recorded on the job and retried by later ticks; the
   * consumer de-duplicates by eventId, so a re-publish cannot be applied twice.
   */
  async publish(jobId, payload, previousAttempts, { recordOnJob = true } = {}) {
    if (!payload) return false;
    try {
      await this.publishOutcome(payload);
      if (recordOnJob) await recordOutcomePublish(jobId, { published: true, attempts: previousAttempts + 1 });
      return true;
    } catch (err) {
      schedulerLogger.warn('scheduled_retry_outcome_publish_failed', { jobId, error: err.message });
      if (recordOnJob) await recordOutcomePublish(jobId, { published: false, attempts: previousAttempts + 1, error: err.message }).catch(() => {});
      return false;
    }
  }

  async republishPendingOutcomes(skipIds = new Set()) {
    const pending = await listUnpublishedOutcomes(this.settings.batchSize, this.settings.maxOutcomePublishAttempts, this.settings.merchantId || null);
    let published = 0;
    for (const row of pending) {
      if (skipIds.has(row.id)) continue;
      const attempts = Number(row.job_result?.publishAttempts || 0);
      if (await this.publish(row.id, row.job_result?.outcomePayload, attempts)) published += 1;
    }
    return published;
  }
}

let singleton = null;

export function startRetryScheduler(deps = {}) {
  if (!singleton) singleton = new RetrySchedulerWorker(deps);
  singleton.start();
  return singleton;
}

export async function stopRetryScheduler() {
  if (singleton) await singleton.stop();
  singleton = null;
}

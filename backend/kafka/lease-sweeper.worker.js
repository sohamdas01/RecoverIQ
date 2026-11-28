/**
 * Expired-lease sweeper for Kafka events (processed_events, migration 0006).
 *
 * A worker that crashes mid-event leaves its `recovery_pipeline` row in 'processing'. Kafka usually
 * redelivers the uncommitted message to another worker within seconds, i.e. while the lease is still
 * live, so that redelivery is skipped ('in_progress') and its offset committed. Without this sweeper
 * nothing would ever finish such an event.
 *
 * Each pass:
 *  1. counts expired leases (database clock) for the metrics gauge;
 *  2. claims stranded events whose lease expired AND whose backoff (base * 2^(attempts-1), capped) has
 *     passed, with FOR UPDATE SKIP LOCKED in one UPDATE: concurrent sweepers never claim the same event,
 *     and the claim bumps `attempts`, fencing out the previous holder;
 *  3. resumes each one with the crash-safe runner (recovery-pipeline.runner.js): it never repeats an
 *     external action, and parks unknown payment results for reconciliation;
 *  4. once an event has used KAFKA_EVENT_MAX_ATTEMPTS claims it is exhausted: dead-lettered through the
 *     existing DLQ if nothing durable happened yet (safe to replay), otherwise parked for
 *     reconciliation (a replay would run the pipeline, and possibly a payment, again).
 *
 * Only the sweeper's own topic is swept (rows record the topic they were consumed from), so a process
 * never recovers events of another environment sharing the database (e.g. test topics).
 */
import os from 'os';
import crypto from 'crypto';
import { config } from '../services/config/index.js';
import {
  CONSUMERS,
  claimExpiredLeases,
  countExpiredLeases,
  findPriorPipelineRun,
  markDeadLettered,
  markReconciliationRequired,
  releaseClaim,
} from '../db/queries/processed-events.queries.js';
import { runPipelineEvent, recordLeaseRecoveryAudit, RESOLUTIONS } from './consumers/recovery-pipeline.runner.js';
import { routeToDlq } from './dlq.service.js';
import { setIdempotencyMarker } from '../redis/redis.client.js';
import { ObservabilityService } from '../services/observability/observability.service.js';
import { logger } from '../services/logger/index.js';
import { metrics } from '../services/metrics/index.js';

const sweeperLogger = logger.withComponent('lease_sweeper');
const CONSUMER = CONSUMERS.RECOVERY_PIPELINE;

export class LeaseSweeperWorker {
  /**
   * @param {Object} [opts]
   * @param {string} [opts.workerId]
   * @param {Object} [opts.settings] overrides: pollIntervalMs, batchSize, backoffBaseSeconds,
   *   backoffMaxSeconds, leaseSeconds, maxAttempts, topic, merchantId (optional scope)
   * @param {Object} [opts.deps] { orchestrator, publishOutcome } for the runner (tests)
   * @param {Object} [opts.hooks] runner test seam (crash simulation)
   * @param {Object} [opts.orchestratorOptions] extra orchestrator options (tests)
   */
  constructor({ workerId, settings = {}, deps = null, hooks = null, orchestratorOptions = null } = {}) {
    this.workerId = workerId || `sweeper:${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
    this.settings = {
      ...config.kafka.leaseRecovery,
      leaseSeconds: config.kafka.claimLeaseSeconds,
      maxAttempts: config.kafka.maxEventAttempts,
      topic: config.kafka.paymentEventsTopic,
      merchantId: null,
      ...settings,
    };
    this.deps = deps;
    this.hooks = hooks;
    this.orchestratorOptions = orchestratorOptions;
    this.timer = null;
    this.running = null;
  }

  start() {
    if (this.timer) return;
    sweeperLogger.info('lease_sweeper_started', {
      workerId: this.workerId,
      topic: this.settings.topic,
      pollIntervalMs: this.settings.pollIntervalMs,
      maxAttempts: this.settings.maxAttempts,
    });
    const tick = () => {
      if (this.running) return; // never overlap passes in one process
      this.running = this.runOnce()
        .catch((err) => sweeperLogger.error('lease_sweeper_pass_failed', { workerId: this.workerId, error: err.message }))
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

  /** One pass. Returns what was found and what happened to each claimed event. */
  async runOnce() {
    const s = this.settings;
    const scope = { consumer: CONSUMER, topic: s.topic || null, merchantId: s.merchantId || null };
    const expired = await countExpiredLeases(scope);
    metrics.setExpiredLeases(CONSUMER, expired);

    const rows = await claimExpiredLeases({
      ...scope,
      workerId: this.workerId,
      limit: s.batchSize,
      leaseSeconds: s.leaseSeconds,
      backoffBaseSeconds: s.backoffBaseSeconds,
      backoffMaxSeconds: s.backoffMaxSeconds,
    });

    const results = [];
    for (const row of rows) results.push(await this.recover(row));
    if (rows.length) sweeperLogger.warn('lease_sweeper_recovered', { workerId: this.workerId, expired, results });
    return { workerId: this.workerId, expired, claimed: rows.length, results };
  }

  async recover(row) {
    metrics.recordLeaseExpired(CONSUMER, 'sweeper');
    const base = {
      eventId: row.event_id,
      transactionId: row.transaction_id,
      merchantId: row.merchant_id,
      attempt: row.attempts,
      previousAttempts: Number(row.previous_attempts),
    };

    if (base.previousAttempts >= this.settings.maxAttempts) {
      return this.exhaust(row, base, {
        failureType: 'transient_exhausted',
        reason: `Event processing did not finish after ${base.previousAttempts} attempts (lease expired each time). Last error: ${row.last_error || 'worker stopped without reporting'}.`,
      });
    }

    const event = { ...(row.payload || {}), eventId: row.event_id, transactionId: row.payload?.transactionId || row.transaction_id };
    if (!event.transactionId) {
      return this.exhaust(row, base, { failureType: 'database_error', reason: 'Stranded event has no transaction id to resume with.' });
    }

    try {
      const run = await runPipelineEvent({
        event,
        freshClaim: false,
        source: 'sweeper',
        hooks: this.hooks,
        deps: this.deps,
        orchestratorOptions: this.orchestratorOptions,
      });
      metrics.recordLeaseRecovery(CONSUMER, 'sweeper', run.resolution);
      if (run.completed) await setIdempotencyMarker(`idempotency:recovery_processed:${row.event_id}`, 86400);
      if (run.resolution !== RESOLUTIONS.NOT_OWNED) {
        await recordLeaseRecoveryAudit({ event, source: 'sweeper', attempt: row.attempts, run });
      }
      return { ...base, resolution: run.resolution, completed: run.completed, decisionId: run.decisionId || null };
    } catch (err) {
      if (err.isEntityMissing) {
        return this.exhaust(row, base, { failureType: 'database_error', reason: err.message });
      }
      // Give the lease back so the backoff starts now; the next claim is attempt + 1.
      await releaseClaim({ consumer: CONSUMER, eventId: row.event_id, attempt: row.attempts, error: err.message }).catch(() => {});
      metrics.recordLeaseRecovery(CONSUMER, 'sweeper', 'error');
      sweeperLogger.error('lease_recovery_failed', { eventId: row.event_id, attempt: row.attempts, error: err.message });
      return { ...base, resolution: 'error', error: err.message };
    }
  }

  /**
   * Attempts used up (or the event cannot be resumed). Dead-letter only if nothing durable happened;
   * an event that already has a case is parked for reconciliation instead (never replayed blindly).
   */
  async exhaust(row, base, { failureType, reason }) {
    const prior = await findPriorPipelineRun(row.event_id, row.first_seen_at);
    if (prior) {
      const note = {
        reason: `Attempts exhausted after the case was created: ${reason}`,
        caseId: prior.decision.id,
        toolName: prior.decision.recommended_action,
        detectedBy: 'sweeper',
        detectedAt: new Date().toISOString(),
      };
      await markReconciliationRequired({ consumer: CONSUMER, eventId: row.event_id, result: { caseId: prior.decision.id, reconciliation: note }, error: reason });
      await ObservabilityService.recordLifecycleEvent({
        transactionId: prior.decision.transaction_id,
        caseId: prior.decision.id,
        eventId: row.event_id,
        eventType: 'reconciliation_required',
        level: 'WARN',
        details: { channel: 'system_reconciliation', ...note },
      }).catch(() => {});
      metrics.recordLeaseExhausted(CONSUMER, 'reconciliation');
      metrics.recordEventReconciliationRequired(note.toolName);
      return { ...base, resolution: 'exhausted', route: 'reconciliation', decisionId: prior.decision.id };
    }

    const dlq = await routeToDlq({
      topic: row.topic || this.settings.topic,
      partition: row.partition ?? undefined,
      offset: row.kafka_offset ?? undefined,
      error: new Error(reason),
      failureType,
      retryCount: base.previousAttempts,
      originalPayload: row.payload || { eventId: row.event_id, transactionId: row.transaction_id },
      originalEventId: row.event_id,
      transactionId: row.transaction_id,
      customerId: row.payload?.customerId,
    });
    await markDeadLettered({
      consumer: CONSUMER,
      eventId: row.event_id,
      result: { dlqEventId: dlq.eventId, failureType, reason: 'lease_recovery_exhausted', attempts: base.previousAttempts, detail: reason },
    });
    if (row.transaction_id) {
      await ObservabilityService.recordLifecycleEvent({
        transactionId: row.transaction_id,
        eventId: row.event_id,
        eventType: 'event_dead_lettered',
        level: 'WARN',
        details: { channel: 'system_recovery', consumer: CONSUMER, dlqEventId: dlq.eventId, failureType, attempts: base.previousAttempts, reason },
      }).catch(() => {});
    }
    metrics.recordDlqRouted(row.topic || this.settings.topic, failureType);
    metrics.recordLeaseExhausted(CONSUMER, 'dlq');
    return { ...base, resolution: 'exhausted', route: 'dlq', dlqEventId: dlq.eventId };
  }
}

let singleton = null;

export function startLeaseSweeper(opts = {}) {
  if (!singleton) singleton = new LeaseSweeperWorker(opts);
  singleton.start();
  return singleton;
}

export async function stopLeaseSweeper() {
  if (singleton) await singleton.stop();
  singleton = null;
}

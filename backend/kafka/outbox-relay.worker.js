/**
 * Outbox relay (table event_outbox, migration 0007).
 *
 * Publishes outbox messages that were not published inline: Kafka was down when the event was
 * accepted, or the process died between the database commit and the publish. Each pass claims due
 * pending rows (FOR UPDATE SKIP LOCKED + lease), publishes them, and marks them published; a failure
 * backs off exponentially (database clock) and is retried until it succeeds. Nothing is ever dropped.
 *
 * A relay only handles its own environment's topics (rows record their topic), so processes sharing
 * one database (a dev backend and a test run) never publish each other's messages.
 */
import os from 'os';
import crypto from 'crypto';
import { config } from '../services/config/index.js';
import {
  OUTBOX_KINDS,
  claimPendingOutbox,
  countPendingOutbox,
  markClaimedPublished,
  publishOutboxMessage,
  recordOutboxFailure,
  topicForKind,
} from './outbox.js';
import { logger } from '../services/logger/index.js';
import { metrics } from '../services/metrics/index.js';

const relayLogger = logger.withComponent('outbox_relay');

export class OutboxRelayWorker {
  constructor({ workerId, settings = {} } = {}) {
    this.workerId = workerId || `outbox:${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
    this.settings = {
      ...config.outbox,
      topics: [topicForKind(OUTBOX_KINDS.PAYMENT_EVENT), topicForKind(OUTBOX_KINDS.OUTCOME_EVENT)],
      merchantId: null,
      ...settings,
    };
    this.timer = null;
    this.running = null;
  }

  start() {
    if (this.timer) return;
    relayLogger.info('outbox_relay_started', { workerId: this.workerId, topics: this.settings.topics, pollIntervalMs: this.settings.pollIntervalMs });
    const tick = () => {
      if (this.running) return;
      this.running = this.runOnce()
        .catch((err) => relayLogger.error('outbox_relay_pass_failed', { workerId: this.workerId, error: err.message }))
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

  async runOnce() {
    const s = this.settings;
    const rows = await claimPendingOutbox({
      workerId: this.workerId, topics: s.topics, limit: s.batchSize, leaseSeconds: s.leaseSeconds, merchantId: s.merchantId,
    });
    const results = [];
    for (const row of rows) {
      try {
        await publishOutboxMessage(row.kind, row.payload);
        const marked = await markClaimedPublished({ id: row.id, workerId: this.workerId });
        if (marked) metrics.recordOutboxPublished(row.kind, 'relay');
        results.push({ id: row.id, eventId: row.event_id, kind: row.kind, published: true, attempt: row.attempts });
      } catch (err) {
        metrics.recordOutboxPublishFailure(row.kind, 'relay');
        await recordOutboxFailure({
          id: row.id, workerId: this.workerId, error: err.message, backoffBaseSeconds: s.backoffBaseSeconds, backoffMaxSeconds: s.backoffMaxSeconds,
        }).catch(() => {});
        results.push({ id: row.id, eventId: row.event_id, kind: row.kind, published: false, attempt: row.attempts, error: err.message });
      }
    }
    const backlog = await countPendingOutbox({ topics: s.topics, merchantId: s.merchantId });
    metrics.setOutboxBacklog(backlog.pending, backlog.oldestSeconds);
    if (rows.length) relayLogger.info('outbox_relay_pass', { workerId: this.workerId, claimed: rows.length, results, backlog });
    return { workerId: this.workerId, claimed: rows.length, results, backlog };
  }
}

let singleton = null;

export function startOutboxRelay(opts = {}) {
  if (!singleton) singleton = new OutboxRelayWorker(opts);
  singleton.start();
  return singleton;
}

export async function stopOutboxRelay() {
  if (singleton) await singleton.stop();
  singleton = null;
}

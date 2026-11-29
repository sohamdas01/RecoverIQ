# Kafka event idempotency and replay rules

RecoverIQ applies each Kafka event's business effects at most once per consumer. PostgreSQL is the source of truth for this. Redis is only a cache.

## Why

Earlier, idempotency lived only in Redis, with a 24-hour TTL. Consumers also started a new consumer group at the beginning of a topic.

Test runs used fresh groups, so they re-read real merchant events after the Redis keys had expired. One of those duplicates, a blocked duplicate case, overwrote a recovered payment (incident `bb8b9991` / `88de2f62`).

## Table `processed_events` (migration `0005_durable_event_idempotency`)

| Column | Meaning |
|---|---|
| `consumer` | The logical handler, **not** the Kafka group id. Values: `recovery_pipeline` (payment-events), `outcome_reconciler` (recovery-outcomes), `dlq_replay` (operator replays). |
| `event_id` | The event's own `eventId`. For `dlq_replay`, the DLQ record id. |
| `status` | One of `processing`, `completed`, `dead_lettered`, `failed` or `reconciliation_required` (migration 0006). A `CHECK` constraint enforces the list. |
| `lease_expires_at` | When an exclusive `processing` claim expires. |
| `original_event_id`, `replayed_from_dlq_id` | Replay lineage. |
| `topic`, `partition`, `kafka_offset`, `consumer_group` | Where the event was seen. |
| `transaction_id`, `merchant_id` | Tenant attribution. |
| `attempts` | How many times the event has been claimed. |
| `result` | What the event did, for example `caseId` or `outcomeEventId`. While processing, it also holds the checkpointed `outcomePayload`. |
| `payload` | The validated event (migration 0006). The lease sweeper resumes or dead-letters a stranded event from it. |
| `claimed_by`, `last_error` | The worker that holds the lease, and the last failure (migration 0006). |

Constraints and indexes:
- **`PRIMARY KEY (consumer, event_id)`** guarantees one application per consumer per event.
- Indexes on `transaction_id`, `original_event_id` and `(status, lease_expires_at)`.
- There are no foreign keys, so rows can be written even when the event's transaction does not exist. Rows are never deleted.

The migration also backfills `completed` rows from the existing audit trail. Nothing else is changed. The sources are:
- Decision lineage and `recovery_received` audit messages → `recovery_pipeline`.
- Reconciliation audit messages and action results → `outcome_reconciler`.
- `event_replayed` audit messages → `dlq_replay`.

This means an offset reset after deployment cannot re-run history.

## Idempotency flow

### `outcome_reconciler`: atomic with the business writes

1. **Fast path:** if a Redis marker exists, skip. A marker is written only *after* the database commit.
2. **Ledger read:** if the ledger row is `completed` or `dead_lettered`, skip.
3. In **one** database transaction:
   - Insert the ledger row as `completed`, using `ON CONFLICT DO NOTHING`. If it conflicts, the event is a duplicate: write nothing.
   - Lock the payment and the case with `SELECT … FOR UPDATE`.
   - Apply the terminal-state invariants: recovered is final, abandoned can only become recovered, superseded is final, and a decided case is not re-opened.
   - Write the status changes, the action and the audit message.

   A concurrent duplicate blocks on the primary key until the first transaction ends. If the first one committed, the duplicate finds the row and writes nothing. If it rolled back, the duplicate applies the event.
4. Commit. Then set the Redis marker. Then **commit the Kafka offset**.

### `recovery_pipeline`: claim → run → complete

The recovery pipeline makes external calls and runs tools, so it cannot be a single database transaction. It uses an exclusive claim instead:

1. Redis fast path, as above.
2. **Claim** with `INSERT … ON CONFLICT DO UPDATE … WHERE (status = 'processing' AND lease expired) OR status = 'failed'`.
   - If the claim fails because the row is `completed` or `dead_lettered`, skip.
   - If another worker holds a live lease, skip as `in_progress`.
3. Run the pipeline. Payment safety is unchanged: the policy engine, the terminal-state rules, the cooldown claim, and the `attempt_recovery` per-payment lock that re-reads the payment.
4. **Checkpoint** the outcome payload in the ledger row. Its `eventId` is derived from the payment event's id, so it is the same on every run.
5. Publish the outcome. Then mark the row `completed` (with `caseId` and `outcomeEventId`). Then set the Redis marker. Then commit the offset.
6. If a worker crashes mid-run, its lease expires. The lease sweeper (or a later redelivery) then **resumes** the event; see "Expired leases" below. It never simply re-runs it.

### Failures

If processing fails **before** the event's case exists, nothing durable has happened yet. The event is routed to the DLQ, as before, and marked **`dead_lettered`** before the offset is committed.

If processing fails **after** the case exists, the event is **not** dead-lettered: a replay would run the pipeline, and possibly a payment, again. Instead the claim is released and the lease-recovery path finishes the event from its case.

A redelivery or an offset reset never re-runs a dead-lettered event on its own. An operator replay is the only way to run it again.

## Expired leases (migration 0006)

### The problem

A worker that dies mid-event leaves its row in `processing`. Kafka usually redelivers the uncommitted message to another worker within seconds, while the lease (300 seconds) is still live. That redelivery is skipped as `in_progress` and its offset committed. Nothing else would ever finish the event.

### The lease sweeper

`kafka/lease-sweeper.worker.js` periodically finishes these stranded events.

**What it claims:** events whose lease has expired **and** whose backoff has passed. Both are measured on the database clock:

```
lease_expires_at + min(KAFKA_LEASE_BACKOFF_BASE_SECONDS * 2^(attempts - 1), KAFKA_LEASE_BACKOFF_MAX_SECONDS) <= now()
```

**How a claim works:**
- One `UPDATE … FROM (SELECT … FOR UPDATE SKIP LOCKED)`, which re-checks the conditions. Two sweepers, or a sweeper and a redelivery, can never claim the same event.
- Every claim increments `attempts`, which fences out the previous holder.
- If a recovery attempt fails, the sweeper gives the lease back immediately (`lease_expires_at = now()`, plus `last_error`), so the backoff starts at once.

**Scope:** a sweeper sweeps only its own topic, because rows record the topic they came from. It can also be limited to one merchant (`merchantId` setting). Test runs and dev backends that share a database therefore never touch each other's events.

**Redelivery:** a consumer delivery that finds an expired lease past its backoff takes the event over the same way, with the same bounded attempts.

### Resuming without repeating external actions

The runner (`kafka/consumers/recovery-pipeline.runner.js`) first looks at what the earlier run of the **same** event already made durable:

| What the earlier run left behind | What happens |
|---|---|
| Nothing (it crashed before the case was created) | The pipeline runs. A **unique index** (`decisions_pipeline_event_uidx` on `lineage.pipelineEventId`) means one event can have only one case. A stale worker that wakes up later fails to create a second case and stops (`concurrent_owner`). |
| A checkpointed outcome (crash while publishing, or while completing the ledger row) | The exact checkpointed payload is published again, with the same `eventId`. The outcome consumer's ledger applies it once. Then the row is completed. |
| A case with no executing action, or a finished action | The outcome is rebuilt from the stored case and action, then published and completed. Nothing is executed. |
| An `attempt_recovery` case whose payment call **never reached the gateway** | Proven by a **fence**: the runner stamps the payment's attempt slot (`transactions.last_recovery_attempt_at`), but only if no attempt was stamped after the action was created. The execution gate stamps the same column, row-locked, right before a charge, so exactly one of them can win. If the fence wins, the case is recorded as interrupted (`blocked`, rule `RULE_EXECUTION_INTERRUPTED`, action `skipped`) and **nothing is charged**. The payment stays open for later recovery. |
| An action that **started but whose result was never recorded**, for example a payment that passed the gate (crash after the external call) | **`reconciliation_required`** (see below). No retry and no outcome is published. |

The action **idempotency key** is `<pipelineEventId>:<tool>`. It is stored on the action row and passed to the tool, so an external system that supports idempotency keys, and a human reconciling the attempt, can match it.

### `reconciliation_required`

When an event is parked for reconciliation:
- The ledger row gets `status = 'reconciliation_required'`, with the reason and evidence (payment status, attempt timestamp, action time, idempotency key).
- The action's status is set to `reconciliation_required`.
- An audit message `reconciliation_required` is added (channel `system_reconciliation`).
- The metric `kafka_event_reconciliation_required_total` is incremented.

After that, automation leaves it alone:
- Sweeps and redeliveries skip it.
- A DLQ replay of the original is refused with **409 `ORIGINAL_REQUIRES_RECONCILIATION`**, unless an operator forces it. A forced replay is recorded and still passes every payment-safety rule.

`listReconciliationRequired()` in `db/queries/processed-events.queries.js` lists the parked events.

### Bounded attempts and the DLQ

`KAFKA_EVENT_MAX_ATTEMPTS` (default 5) caps the total number of claims, counting the first delivery. Once it is used up:
- **If no case exists**, the event is routed through the existing DLQ (`transient_exhausted`, with the stored payload, so it is replayable) and marked `dead_lettered` (`result.reason = 'lease_recovery_exhausted'`). An audit message `event_dead_lettered` is added.
- **If a case exists**, the event is parked as `reconciliation_required` instead.

### Audit and metrics

Each event taken over by a sweeper or a redelivery adds an `event_lease_recovered` audit message (channel `system_recovery`) with the resolution.

| Metric | Meaning |
|---|---|
| `kafka_event_leases_expired{consumer}` | Gauge: `processing` rows whose lease has expired, as of the last sweep. |
| `kafka_event_lease_expired_total{consumer,source}` | Counter: expired leases claimed for recovery, by `source` (`sweeper` or `redelivery`). |
| `kafka_event_lease_recoveries_total{consumer,source,resolution}` | Counter: how each recovery ended. Resolutions are `processed`, `republished`, `finalized`, `interrupted`, `reconciliation_required`, `concurrent_owner`, `not_owned` and `error`. |
| `kafka_event_lease_exhausted_total{consumer,route}` | Counter: stranded events that ran out of attempts, by `route` (`dlq` or `reconciliation`). |
| `kafka_event_reconciliation_required_total{tool}` | Counter: events parked for a human. |

## The three kinds of repeat delivery

| Kind | Example | What happens |
|---|---|---|
| Accidental duplicate | Producer retry; the same event published twice | Same `eventId`, so it is skipped (`duplicate_event_id`). |
| Normal Kafka redelivery | Rebalance, restart, offset reset, new group | Same `eventId`, so it is skipped. An expired in-progress claim is reclaimed after its lease (crash recovery). |
| Explicit operator replay | `POST /api/admin/events/:dlqEventId/replay` (platform role) or `scripts/replay-event.js` | A **new** `eventId`, with `originalEventId` and `replayedFromDlqId` recorded. Audited. |

## DLQ replay rules

- One replay per DLQ record. The `dlq_replay` row is claimed exclusively before publishing, so concurrent requests cannot both publish. A second replay returns **409**.
- A replay is refused (**409 `ORIGINAL_ALREADY_PROCESSED`**) when the target consumer's ledger shows the original event as `completed`, because replaying it would apply it twice.
- `force: true` overrides both refusals. It is recorded (`forced: true`, `replayCount`) in the ledger and in the `event_replayed` audit message.
- A replay never bypasses payment safety. Replayed payment events go through the full policy engine. Replayed outcomes go through the terminal-state invariants, so a recovered payment stays recovered.
- If publishing fails, the replay row is marked `failed`, and the replay may be retried.
- Redis and in-memory replay history are used only when the database cannot be read.

## Kafka consumer startup and offsets

Consumer groups and topics are stable and come from the environment:

| Variable | Default |
|---|---|
| `KAFKA_RECOVERY_GROUP` | `recovery-worker-group` |
| `KAFKA_OUTCOME_GROUP` | `outcome-worker-group` |
| `KAFKA_PAYMENT_TOPIC` | `payment-events` |
| `KAFKA_OUTCOME_TOPIC` | `recovery-outcomes` |
| `KAFKA_DLQ_TOPIC` | `dead-letter-events` |

Two more settings control startup:
- **`KAFKA_CONSUMER_INITIAL_OFFSET`** (`earliest` by default, or `latest`) applies **only to a group with no committed offsets**. A group that has committed offsets always resumes from them, so nothing unprocessed is skipped. `earliest` is safe because the ledger deduplicates. The chosen policy is logged at startup.
- **`KAFKA_EVENT_CLAIM_LEASE_SECONDS`** (300 by default) sets the lease for the pipeline claim.
- **`KAFKA_EVENT_MAX_ATTEMPTS`** (5 by default) caps the total number of claims per event.
- **`KAFKA_LEASE_SWEEPER_ENABLED`** turns the sweeper on or off. By default it is on only when `NODE_ENV=production`, because a dev backend shares its database with test runs.
- **`KAFKA_LEASE_SWEEPER_POLL_MS`** (30000) and **`KAFKA_LEASE_SWEEPER_BATCH_SIZE`** (10) control how often it runs and how much it claims per pass.
- **`KAFKA_LEASE_BACKOFF_BASE_SECONDS`** (30) and **`KAFKA_LEASE_BACKOFF_MAX_SECONDS`** (3600) set the backoff.

Offsets are committed manually (`autoCommit: false`), and always after the database result is durable: `completed`, or `dead_lettered` once the event is in the DLQ.

## Tests never touch real events

- `tests/helpers/run-tests.mjs` points every test process at the `recoveriq-test.*` topics and consumer groups.
- In a test process, `kafka.client.js` **refuses any subscription** outside `recoveriq-test.*`.
- Tests that start a worker either begin at the topic's end (`tests/helpers/kafka-fixtures.js`) or use their own throwaway topic.

/**
 * Backend test runner: `npm test` (all files) or `npm run test:file -- tests/x.test.js`.
 *
 * Wraps `node --test` so every run is isolated and leaves no pending work behind:
 *  - gives the run an id and a run file; every test process (see test-tenant.setup.js) and every
 *    merchant created through auth-fixtures records its merchant id in that file;
 *  - each test file runs against its own throwaway merchant, never the real Default Merchant;
 *  - after all files finish, waits for late asynchronous work (e.g. a Kafka consumer still processing
 *    an event a test published) to settle, then cancels any scheduled retry job still pending in
 *    THIS run's merchants: marked `skipped`, never deleted. Nothing outside the run is touched.
 *
 * Lists test files itself, so it does not depend on shell or Node glob support.
 */
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';
import * as dotenv from 'dotenv';
import { buildPgConnection } from '../../../drizzle/db-connection.js';

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
process.chdir(backendDir);
dotenv.config();

const runId = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
const runFile = path.join(os.tmpdir(), `recoveriq-test-run-${runId}.txt`);
fs.writeFileSync(runFile, '');

const SETTLE_QUIET_MS = 5000; // no new decisions in the run's merchants for this long ...
const SETTLE_MAX_MS = 30000; // ... or give up waiting after this long

const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : fs.readdirSync('tests').filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join('tests', f));

// Kafka isolation: every test process publishes to and consumes from dedicated test topics and test
// consumer groups, never the real ones (whatever backend/.env says). kafka.client.js additionally
// refuses any subscription outside 'recoveriq-test.*' in a test process.
const TEST_KAFKA = {
  KAFKA_PAYMENT_TOPIC: 'recoveriq-test.payment-events',
  KAFKA_OUTCOME_TOPIC: 'recoveriq-test.recovery-outcomes',
  KAFKA_DLQ_TOPIC: 'recoveriq-test.dead-letter-events',
  KAFKA_RECOVERY_GROUP: 'recoveriq-test.recovery-worker-group',
  KAFKA_OUTCOME_GROUP: 'recoveriq-test.outcome-worker-group',
};
const env = { ...process.env, ...TEST_KAFKA, RECOVERIQ_TEST_RUN_ID: runId, RECOVERIQ_TEST_RUN_FILE: runFile };
const child = spawn(process.execPath, ['--test', '--import', './tests/helpers/test-tenant.setup.js', ...files], { stdio: 'inherit', env });

async function withClient(fn) {
  const { connectionString, ssl } = buildPgConnection();
  const client = new pg.Client({ connectionString, ssl, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function finalSweep() {
  const ids = [...new Set(fs.readFileSync(runFile, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean))]
    .filter((id) => id !== 'merchant_default');
  if (!ids.length) return;

  await withClient(async (c) => {
    // Let late work (Kafka consumers acting on events this run published) finish first.
    const started = Date.now();
    for (;;) {
      const { rows } = await c.query(
        `SELECT EXTRACT(EPOCH FROM (now() - MAX(d.created_at))) * 1000 AS quiet_ms
           FROM decisions d JOIN transactions t ON t.id = d.transaction_id
          WHERE t.merchant_id = ANY($1::text[])`,
        [ids]
      );
      const quietMs = rows[0].quiet_ms === null ? Infinity : Number(rows[0].quiet_ms);
      if (quietMs >= SETTLE_QUIET_MS || Date.now() - started >= SETTLE_MAX_MS) break;
      await new Promise((r) => setTimeout(r, 1000));
    }

    const res = await c.query(
      `UPDATE actions a
          SET job_status      = 'skipped',
              job_finished_at = now(),
              job_locked_by   = NULL,
              job_locked_at   = NULL,
              job_result      = COALESCE(a.job_result, '{}'::jsonb) || jsonb_build_object(
                'cancelled', true,
                'reason', 'Test cleanup: scheduled by this backend test run; not a real recovery.',
                'cancelledBy', 'test cleanup',
                'cancelledAt', now())
         FROM decisions d
         JOIN transactions t ON t.id = d.transaction_id
        WHERE d.id = a.decision_id
          AND a.job_status = 'scheduled'
          AND t.merchant_id = ANY($1::text[])
          AND t.merchant_id <> 'merchant_default'`,
      [ids]
    );
    console.log(`[test-run ${runId}] ${ids.length} test merchant(s); cancelled ${res.rowCount} late scheduled retry job(s)`);
  });
}

child.on('exit', async (code, signal) => {
  try {
    await finalSweep();
  } catch (err) {
    console.warn(`[test-run ${runId}] final cleanup failed: ${err.message}`);
  } finally {
    fs.rmSync(runFile, { force: true });
  }
  process.exit(code ?? (signal ? 1 : 0));
});

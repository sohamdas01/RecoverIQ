/**
 * Backend test isolation (loaded with `node --test --import ./tests/helpers/test-tenant.setup.js`).
 *
 * The test runner starts one process per test file; this module runs first in each of them:
 *  1. Creates a throwaway merchant for this process and points DEFAULT_MERCHANT_ID at it
 *     (RECOVERIQ_TEST_TENANT_ID, read by drizzle/schema.js). Every row a test creates "without a
 *     merchant" therefore lands in this test merchant, never in the real Default Merchant.
 *  2. After the file's tests finish, cancels (marks `skipped`, never deletes) any scheduled retry
 *     jobs still pending in merchants created by THIS process: the per-process tenant plus every
 *     merchant made through tests/helpers/auth-fixtures.js. Nothing else is touched.
 *
 * Uses its own pg Client (not the shared pool) so it never keeps a test process alive.
 */
import crypto from 'crypto';
import fs from 'fs';
import { after } from 'node:test';
import pg from 'pg';
import * as dotenv from 'dotenv';
import { buildPgConnection } from '../../../drizzle/db-connection.js';

dotenv.config();

const runId = process.env.RECOVERIQ_TEST_RUN_ID || 'adhoc';
const tenantId = `test_tenant_${runId}_${crypto.randomBytes(4).toString('hex')}`;
process.env.RECOVERIQ_TEST_TENANT_ID = tenantId;

// Merchants created by this process (filled by auth-fixtures.js createTestMerchant). When run through
// tests/helpers/run-tests.mjs they are also written to the run file for the end-of-run sweep.
globalThis.__RECOVERIQ_TEST_MERCHANT_IDS__ = globalThis.__RECOVERIQ_TEST_MERCHANT_IDS__ || new Set();
globalThis.__RECOVERIQ_TEST_MERCHANT_IDS__.add(tenantId);
if (process.env.RECOVERIQ_TEST_RUN_FILE) fs.appendFileSync(process.env.RECOVERIQ_TEST_RUN_FILE, `${tenantId}\n`);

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

try {
  await withClient((c) => c.query(
    'INSERT INTO merchants (id, name, webhook_secret) VALUES ($1, $2, $3)',
    [tenantId, `Test Tenant ${tenantId.slice(-8)}`, crypto.randomBytes(32).toString('hex')]
  ));
} catch (err) {
  // Without a database the DB-backed tests fail on their own; pure unit tests still run.
  console.warn(`[test-tenant] could not create test merchant ${tenantId}: ${err.message}`);
}

after(async () => {
  const ids = [...globalThis.__RECOVERIQ_TEST_MERCHANT_IDS__];
  try {
    const res = await withClient((c) => c.query(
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
    ));
    if (res.rowCount) console.log(`[test-tenant] cancelled ${res.rowCount} leftover scheduled retry job(s) from this test run`);
  } catch (err) {
    console.warn(`[test-tenant] scheduled-job cleanup failed: ${err.message}`);
  }
});

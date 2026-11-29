/**
 * Test fixtures for merchant authentication / tenancy.
 * Creates REAL merchants and users in the test database and issues real tokens, so tests exercise
 * the same DB-backed authentication the API uses in production.
 */
import crypto from 'crypto';
import fs from 'fs';
import { createMerchant, createMerchantUser } from '../../db/queries/merchants.queries.js';
import { hashPassword } from '../../services/auth/password.js';
import { AuthService } from '../../services/auth/auth.service.js';
import { DEFAULT_MERCHANT_ID } from '../../../drizzle/schema.js';

export { DEFAULT_MERCHANT_ID };
export const TEST_PASSWORD = 'correct-horse-battery-staple';

let cachedHash = null;
async function testPasswordHash() {
  if (!cachedHash) cachedHash = await hashPassword(TEST_PASSWORD);
  return cachedHash;
}

const uniq = () => crypto.randomBytes(4).toString('hex');

export async function createTestMerchant(namePrefix = 'Test Merchant') {
  const merchant = await createMerchant({ name: `${namePrefix} ${uniq()}` });
  // Registered so test cleanup (test-tenant.setup.js, run-tests.mjs) touches only what this run created.
  globalThis.__RECOVERIQ_TEST_MERCHANT_IDS__?.add(merchant.id);
  if (process.env.RECOVERIQ_TEST_RUN_FILE) fs.appendFileSync(process.env.RECOVERIQ_TEST_RUN_FILE, `${merchant.id}\n`);
  return merchant;
}

/**
 * Create a user for a merchant and return the user row plus a valid bearer token.
 */
export async function createTestUser({ merchantId, role = 'admin', email, status = 'active' } = {}) {
  const user = await createMerchantUser({
    merchantId,
    email: email || `${role}.${uniq()}@test.example`,
    passwordHash: await testPasswordHash(),
    role,
    status,
  });
  const token = AuthService.issueMerchantToken({ userId: user.id, merchantId, role });
  return { user, token, email: user.email, password: TEST_PASSWORD };
}

/**
 * Convenience: a user (default role admin) in the "default" merchant. Existing tests create their
 * cases through the query layer without naming a merchant, so those cases live in this tenant.
 * Under `npm test` DEFAULT_MERCHANT_ID is this process's throwaway test merchant (see
 * test-tenant.setup.js), never the real Default Merchant.
 */
export async function createDefaultMerchantUser(role = 'admin') {
  return createTestUser({ merchantId: DEFAULT_MERCHANT_ID, role });
}

export const bearer = (token) => ({ Authorization: `Bearer ${token}` });

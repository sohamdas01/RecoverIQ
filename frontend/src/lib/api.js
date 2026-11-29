import { OPERATIONS, createIdempotencyStore, createOperationRunner, scopeFor } from './idempotency.js';
import { httpErrorMessage } from './case-query.js';

const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL || 'http://localhost:4000/api';

/**
 * Merchant Authentication State Management
 *
 * The session is a bearer token issued by POST /auth/login. It is kept in localStorage so a
 * dashboard session survives reloads; the backend re-validates it (and the user's role) on
 * every request, so nothing stored here is trusted for authorization.
 */
const TOKEN_KEY = 'recoveriq_merchant_token';
const USER_KEY = 'recoveriq_merchant_user';

let memoryToken = null;
let memoryUser = null;

export class AuthError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

export function getAuthToken() {
  if (typeof window !== 'undefined') {
    try {
      return localStorage.getItem(TOKEN_KEY) || memoryToken;
    } catch {
      return memoryToken;
    }
  }
  return memoryToken;
}

export function setAuthToken(token) {
  memoryToken = token;
  if (typeof window === 'undefined') return;
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // storage unavailable (private mode): keep the in-memory token only
  }
}

export function getStoredUser() {
  if (typeof window !== 'undefined') {
    try {
      const raw = localStorage.getItem(USER_KEY);
      if (raw) return JSON.parse(raw);
    } catch {
      // fall through to memory
    }
  }
  return memoryUser;
}

function setStoredUser(user) {
  memoryUser = user;
  if (typeof window === 'undefined') return;
  try {
    if (user) {
      localStorage.setItem(USER_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(USER_KEY);
    }
  } catch {
    // ignore
  }
}

export function clearSession() {
  setAuthToken(null);
  setStoredUser(null);
  // Pending simulator operations belong to this session: never carry their keys into the next one.
  getIdempotencyStore().clearAll();
}

/**
 * Idempotency keys for simulator operations (see ./idempotency.js). Kept in sessionStorage: per tab,
 * survives a reload of an unresolved request, gone when the tab closes.
 */
let idempotencyStore = null;
let runOperation = null;

function getIdempotencyStore() {
  if (!idempotencyStore) {
    let storage = null;
    if (typeof window !== 'undefined') {
      try {
        storage = window.sessionStorage;
      } catch {
        storage = null; // blocked: the store falls back to memory
      }
    }
    idempotencyStore = createIdempotencyStore({ storage });
  }
  return idempotencyStore;
}

function getOperationRunner() {
  if (!runOperation) runOperation = createOperationRunner({ store: getIdempotencyStore() });
  return runOperation;
}

/** The unresolved simulator operation in this tab for the signed-in user, if any. */
export function pendingSimulation(operation = OPERATIONS.SIMULATE_PURCHASE) {
  return getIdempotencyStore().pending({ scope: scopeFor(getStoredUser()), operation });
}

/**
 * Exchange credentials for a session. Resolves with the user profile; throws AuthError on failure.
 */
async function startSession(path, credentials) {
  let res;
  try {
    res = await fetch(`${BACKEND_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials),
      cache: 'no-store',
    });
  } catch {
    throw new AuthError('Could not reach the server. Please try again.', 'NETWORK_ERROR');
  }

  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.token) {
    throw new AuthError(body.message || 'Sign in failed. Please try again.', body.code || 'LOGIN_FAILED');
  }

  setAuthToken(body.token);
  setStoredUser(body.user);
  return body.user;
}

export function login(email, password) {
  return startSession('/auth/login', { email, password });
}

export function loginWithGoogle(idToken) {
  return startSession('/auth/google', { idToken });
}

export function logout() {
  clearSession();
}

/**
 * Validate the stored session against the backend and return the current user (fresh role).
 */
export async function fetchCurrentUser() {
  const res = await request('/auth/me');
  if (!res.ok) throw new Error(`Failed to load session: ${res.statusText}`);
  const body = await res.json();
  setStoredUser(body.user);
  return body.user;
}

let sessionExpiredHandler = null;

/**
 * Registered by <AuthProvider>: called when the backend rejects the stored session (401),
 * so the UI can send the user to /login without this module owning navigation.
 */
export function setSessionExpiredHandler(handler) {
  sessionExpiredHandler = handler;
}

function handleSessionExpired() {
  clearSession();
  if (sessionExpiredHandler) {
    sessionExpiredHandler();
  }
}

function getHeaders({ auth = true, customHeaders = {} } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...customHeaders,
  };
  const token = auth ? getAuthToken() : null;
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

/**
 * Central request helper for authenticated backend calls.
 * A 401 means the session is missing/expired/revoked: clear it and send the user to /login.
 */
async function request(path, { method = 'GET', body, auth = true, headers = {} } = {}) {
  const res = await fetch(`${BACKEND_URL}${path}`, {
    method,
    headers: getHeaders({ auth, customHeaders: headers }),
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });

  if (res.status === 401 && auth) {
    handleSessionExpired();
    throw new AuthError('Your session has expired. Please sign in again.', 'SESSION_EXPIRED');
  }
  return res;
}

/**
 * Parse an action (approve / reject / modify / review) response. Failures resolve to
 * `{ success: false, error }` with the server's message (e.g. "permission denied").
 */
async function actionResult(res) {
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  return {
    success: false,
    code: body.code,
    error: body.message || body.error?.message || body.error || res.statusText || 'Request failed',
  };
}

/**
 * Dashboard & Cases API Client Methods
 */

export async function fetchTransactions() {
  const res = await request('/transactions');
  if (!res.ok) throw new Error(`Failed to fetch transactions: ${res.statusText}`);
  return res.json();
}

export async function fetchDecisions(pendingOnly = false, limit = 50) {
  const query = new URLSearchParams();
  if (pendingOnly) query.set('pending', 'true');
  if (limit) query.set('limit', String(limit));

  const res = await request(`/decisions?${query.toString()}`);
  if (!res.ok) throw new Error(`Failed to fetch decisions: ${res.statusText}`);
  return res.json();
}

/**
 * Search / filter / page the merchant's complete case history (GET /api/decisions/search).
 * `counts` are per outcome tab over search + policy, `total` is the matching cases in `view`,
 * neither depends on the page. Pass back the `asOf` of the first page to keep later pages on the
 * same set of cases.
 */
export async function searchCases({ q = '', policy = 'ALL', view = 'all', limit = 25, offset = 0, asOf = null } = {}) {
  const query = new URLSearchParams();
  if (q.trim()) query.set('q', q.trim());
  if (policy && policy !== 'ALL') query.set('policy', policy);
  if (view && view !== 'all') query.set('view', view);
  query.set('limit', String(limit));
  query.set('offset', String(offset));
  if (asOf) query.set('asOf', asOf);

  const res = await request(`/decisions/search?${query.toString()}`);
  const body = await res.json().catch(() => ({}));
  // statusText is often empty (HTTP/2, proxies): never produce "Failed to search cases:".
  if (!res.ok) throw new Error(httpErrorMessage(res.status, res.statusText, body, 'Case search'));
  return body;
}

export async function fetchDecisionById(id) {
  const res = await request(`/decisions/${id}`);
  if (!res.ok) throw new Error(`Failed to fetch decision: ${res.statusText}`);
  return res.json();
}

export async function fetchLiveActivity(limit = 20) {
  const query = new URLSearchParams({ limit: String(limit) });
  const res = await request(`/decisions/activity?${query.toString()}`);
  if (!res.ok) throw new Error(`Failed to fetch live activity: ${res.statusText}`);
  return res.json();
}

/**
 * Totals over the merchant's complete dataset (GET /api/dashboard/summary), aggregated by the
 * backend. The dashboard never downloads every case just to count them.
 */
export async function fetchDashboardSummary() {
  const res = await request('/dashboard/summary');
  if (!res.ok) throw new Error(`Failed to fetch dashboard summary: ${res.statusText}`);
  return res.json();
}

/**
 * One page of the review queue (newest first) plus `total`, the full queue size.
 */
export async function fetchReviewQueue({ limit = 5, offset = 0 } = {}) {
  const query = new URLSearchParams({ pending: 'true', limit: String(limit), offset: String(offset) });
  const res = await request(`/decisions?${query.toString()}`);
  if (!res.ok) throw new Error(`Failed to fetch review queue: ${res.statusText}`);
  return res.json();
}

export async function fetchCaseExplanation(caseId) {
  let explanationRes = null;
  try {
    explanationRes = await request(`/admin/recovery-cases/${caseId}/explanation`);
    if (explanationRes.ok) {
      return explanationRes.json();
    }
  } catch (err) {
    if (err instanceof AuthError) throw err;
    console.warn('[API] Explanation endpoint unavailable, falling back to decision record:', err.message);
  }

  // Only a server-side/network failure falls back to the decision record. Authorization failures
  // and "not found" (which also covers another merchant's case) must surface, not be masked.
  if (explanationRes && explanationRes.status < 500) {
    const body = await explanationRes.json().catch(() => ({}));
    throw new Error(body.message || `Recovery case '${caseId}' not found`);
  }

  const decRes = await fetchDecisionById(caseId);
  if (decRes.success && decRes.data) {
    const { decision, transaction, customer } = decRes.data;
    const analystData = decision.agentAnalystResponse || {};
    return {
      success: true,
      data: {
        caseId: decision.id,
        transactionId: transaction?.id || decision.transactionId,
        customer: customer || {},
        transaction: transaction || {},
        status: decision.status,
        finalAction: decision.finalAction || decision.recommendedAction,
        ml: {
          score: decision.mlScore,
          probability: decision.mlScore,
          modelVersion: analystData.ml?.modelVersion || 'v1.0.0',
          reasonCodes: analystData.ml?.reasonCodes || [],
          attributions: analystData.ml?.attributions || [],
        },
        agent1: analystData.agent1 || {
          agentName: 'RecoveryAnalyst',
          recommendation: decision.recommendedAction,
          confidence: analystData.confidence || 0.8,
          rationale: decision.reasoning,
          reasonCodes: analystData.reasonCodes || [],
          playbookSources: analystData.playbookSources || [],
        },
        agent2: analystData.agent2 || {
          agentName: 'RecoveryExecutor',
          proposedAction: decision.recommendedAction,
          confidence: analystData.confidence || 0.8,
          rationale: decision.reasoning,
          parameters: analystData.toolParams || {},
        },
        policy: {
          decision: decision.guardrailResult,
          policyVersion: analystData.policyVersion || 'v1',
          primaryRuleId: analystData.ruleId,
          appliedRules: analystData.appliedRules || [],
          reasons: [decision.reasoning],
        },
        humanReview: analystData.humanReview || null,
        execution: analystData.execution || null,
        actions: [],
        timeline: [],
        createdAt: decision.createdAt,
      },
    };
  }
  throw new Error(`Recovery case '${caseId}' not found`);
}

export async function reviewDecision(decisionId, payload) {
  const res = await request(`/decisions/${decisionId}/review`, { method: 'POST', body: payload });
  return actionResult(res);
}

export async function approveCase(caseId, reasoning = 'Approved by merchant') {
  const res = await request(`/admin/recovery-cases/${caseId}/approve`, { method: 'POST', body: { reasoning } });
  return actionResult(res);
}

export async function rejectCase(caseId, reasoning = 'Rejected by merchant') {
  const res = await request(`/admin/recovery-cases/${caseId}/reject`, { method: 'POST', body: { reasoning } });
  return actionResult(res);
}

export async function modifyCase(caseId, { modifiedAction, modifiedParams, reasoning }) {
  const res = await request(`/admin/recovery-cases/${caseId}/modify`, {
    method: 'POST',
    body: { modifiedAction, modifiedParams, reasoning },
  });
  return actionResult(res);
}

/** POST with an Idempotency-Key, normalised to { ok, status, body } for the operation runner. */
async function postIdempotent(path, body, key) {
  const res = await request(path, { method: 'POST', body, headers: { 'Idempotency-Key': key } });
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
}

/**
 * One user-initiated simulation. Network / 5xx retries (and a retry after a page reload) reuse the
 * same Idempotency-Key, so the backend never creates a second event for it; rapid repeat calls with
 * the same details share one request. Resolves like before: the response body, or
 * `{ success: false, code, error }`. Throws only if the server could not be reached at all.
 */
export async function simulatePurchase(payload) {
  return getOperationRunner()({
    scope: scopeFor(getStoredUser()),
    operation: OPERATIONS.SIMULATE_PURCHASE,
    payload,
    send: (key) => postIdempotent('/simulate/purchase', payload, key),
  });
}

/** One batch run: retries reuse the batch key; the backend derives `<key>:<index>` per scenario. */
export async function simulateBatch() {
  return getOperationRunner()({
    scope: scopeFor(getStoredUser()),
    operation: OPERATIONS.SIMULATE_BATCH,
    payload: { batch: 'default_scenarios' },
    send: (key) => postIdempotent('/simulate/batch', undefined, key),
  });
}

/**
 * Customer recovery portal calls: public by design (authorised by the signed link token).
 */
export async function getRecoveryDetails(token) {
  const res = await fetch(`${BACKEND_URL}/recover/${token}`, { cache: 'no-store' });
  return res.json();
}

// Razorpay Checkout for a recovery link (test mode). The backend prices the order from its own
// records; nothing about the amount is sent from here.
export async function createRecoveryCheckoutOrder(token) {
  const res = await fetch(`${BACKEND_URL}/recover/${token}/order`, { method: 'POST', cache: 'no-store' });
  return res.json();
}

// Sends Checkout's signed response for verification. The payment is confirmed only by Razorpay's
// webhook; this just records that the browser's signature checked out.
export async function verifyRecoveryCheckout(token, response) {
  const res = await fetch(`${BACKEND_URL}/recover/${token}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      razorpay_order_id: response.razorpay_order_id,
      razorpay_payment_id: response.razorpay_payment_id,
      razorpay_signature: response.razorpay_signature,
    }),
  });
  return res.json();
}

export async function getRecoveryCheckoutStatus(token) {
  const res = await fetch(`${BACKEND_URL}/recover/${token}/payment-status`, { cache: 'no-store' });
  return res.json();
}

/** Simulator: server-priced products for the Razorpay test checkout. */
export async function fetchRazorpaySimulationProducts() {
  const res = await request('/simulate/razorpay/products');
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `Could not load products: ${res.statusText}`);
  return body;
}

/** Simulator: creates a real Razorpay TEST order for a product (price set by the server). */
export async function createRazorpaySimulationOrder({ productId, customerName, customerEmail }) {
  const res = await request('/simulate/razorpay/order', { method: 'POST', body: { productId, customerName, customerEmail } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `Could not create the test order: ${res.statusText}`);
  return body;
}

/**
 * Ask RecoverIQ Grounded Explainer Query
 *
 * @param {Object} params
 * @param {string} params.question Natural language question
 * @param {string} [params.caseId] Optional case ID filter
 * @returns {Promise<Object>}
 */
export async function askRecoverIQ({ question, caseId, conversationId }) {
  const res = await request('/admin/recovery-cases/ask', {
    method: 'POST',
    body: { question, caseId: caseId || undefined, conversationId: conversationId || undefined },
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.message || `Ask RecoverIQ request failed: ${res.statusText}`);
  }
  return res.json();
}

/**
 * The signed-in merchant's recovery configuration: kill switch status and guardrail thresholds.
 */
export async function fetchMerchantConfig() {
  const res = await request('/merchant/config');
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.message || `Could not load recovery settings: ${res.statusText}`);
  }
  return res.json();
}

/**
 * Turns the merchant's recovery kill switch on or off (merchant admins only; enforced by the API).
 */
export async function setRecoveryKillSwitch({ enabled, reason }) {
  const res = await request('/merchant/config/kill-switch', { method: 'POST', body: { enabled, reason: reason || undefined } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `Could not update the kill switch: ${res.statusText}`);
  return body;
}

/**
 * The signed-in user's saved Ask RecoverIQ conversation, oldest first.
 * The server scopes it to the authenticated merchant and user.
 */
export async function fetchAskHistory(conversationId) {
  const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
  const res = await request(`/admin/recovery-cases/ask/history${query}`);
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.message || `Could not load the conversation: ${res.statusText}`);
  }
  return res.json();
}

/** Clears the signed-in user's saved Ask RecoverIQ conversation. */
export async function clearAskHistory(conversationId) {
  const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
  const res = await request(`/admin/recovery-cases/ask/history/clear${query}`, { method: 'POST' });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.message || `Could not clear the conversation: ${res.statusText}`);
  }
  return res.json();
}

/**
 * Minimal Razorpay client (features #2 and #23). TEST MODE ONLY.
 *
 * - Talks to the Razorpay REST API directly over HTTPS (Basic auth with the key id and secret);
 *   no SDK dependency.
 * - Refuses to run with live keys (`rzp_live_…`) or without a real test key pair.
 * - The key secret never leaves the server: it is used only for API auth and HMAC checks. The key
 *   id is public by design and is what the browser needs to open Razorpay Checkout.
 *
 * Signatures (per Razorpay docs):
 *   Checkout handler:  HMAC_SHA256(key_secret, `${razorpay_order_id}|${razorpay_payment_id}`)
 *   Webhooks:          HMAC_SHA256(webhook_secret, raw request body), header X-Razorpay-Signature
 */
import crypto from 'crypto';
import axios from 'axios';
import { config } from '../config/index.js';

const API_BASE = 'https://api.razorpay.com/v1';

export class RazorpayError extends Error {
  constructor(message, { statusCode = 502, code = 'RAZORPAY_ERROR' } = {}) {
    super(message);
    this.name = 'RazorpayError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const looksUnset = (value) => !value || /placeholder|your_|changeme|^x+$/i.test(String(value));

/** 'test' | 'live' | 'unconfigured' */
export function razorpayMode() {
  const keyId = config.razorpay.keyId || '';
  if (keyId.startsWith('rzp_live_')) return 'live';
  if (keyId.startsWith('rzp_test_') && !looksUnset(config.razorpay.keySecret)) return 'test';
  return 'unconfigured';
}

export function isRazorpayCheckoutAvailable() {
  return razorpayMode() === 'test';
}

export function assertTestModeConfigured() {
  const mode = razorpayMode();
  if (mode === 'live') {
    throw new RazorpayError('Live Razorpay keys are not allowed. RecoverIQ checkout runs in Razorpay test mode only.', { statusCode: 503, code: 'RAZORPAY_LIVE_KEYS_REFUSED' });
  }
  if (mode !== 'test') {
    throw new RazorpayError('Online payment is not configured (Razorpay test keys missing).', { statusCode: 503, code: 'RAZORPAY_NOT_CONFIGURED' });
  }
}

/** The public key id the browser uses to open Checkout. Never the secret. */
export function publicKeyId() {
  assertTestModeConfigured();
  return config.razorpay.keyId;
}

// The HTTP call is swappable so automated tests can return mocked Razorpay responses.
const defaultTransport = async ({ method, path, data }) => {
  const res = await axios({
    method,
    url: `${API_BASE}${path}`,
    data,
    auth: { username: config.razorpay.keyId, password: config.razorpay.keySecret },
    timeout: 10000,
  });
  return res.data;
};
let transport = defaultTransport;

export function __setRazorpayTransportForTests(fn) {
  transport = fn || defaultTransport;
}

/**
 * Creates a Razorpay order. `amount` is in the smallest currency unit (paise for INR) and must come
 * from our own database, never from a browser.
 */
export async function createRazorpayOrder({ amount, currency, receipt, notes = {} }) {
  assertTestModeConfigured();
  if (!Number.isInteger(amount) || amount < 100) {
    throw new RazorpayError(`Invalid order amount ${amount}`, { statusCode: 400, code: 'INVALID_AMOUNT' });
  }
  let order;
  try {
    order = await transport({ method: 'post', path: '/orders', data: { amount, currency, receipt, notes } });
  } catch (err) {
    const detail = err.response?.data?.error?.description || err.message;
    throw new RazorpayError(`Razorpay order creation failed: ${detail}`, { statusCode: 502, code: 'RAZORPAY_ORDER_FAILED' });
  }
  // Never trust the echo blindly: the order must be exactly what we asked for.
  if (!order?.id || order.amount !== amount || order.currency !== currency) {
    throw new RazorpayError('Razorpay returned an order that does not match the request', { statusCode: 502, code: 'RAZORPAY_ORDER_MISMATCH' });
  }
  return order;
}

function safeEqualHex(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/** Verifies the signature Razorpay Checkout hands the browser after a payment. */
export function verifyCheckoutSignature({ orderId, paymentId, signature }) {
  if (!orderId || !paymentId || !signature || looksUnset(config.razorpay.keySecret)) return false;
  const expected = crypto.createHmac('sha256', config.razorpay.keySecret).update(`${orderId}|${paymentId}`).digest('hex');
  return safeEqualHex(signature.trim(), expected);
}

/** Verifies X-Razorpay-Signature over the raw request body. */
export function verifyWebhookSignature(rawBody, signature, secret) {
  if (!rawBody || !signature || typeof signature !== 'string' || looksUnset(secret)) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEqualHex(signature.trim(), expected);
}

/** The platform webhook secret (RAZORPAY_WEBHOOK_SECRET), or null when it is not set. */
export function platformWebhookSecret() {
  return looksUnset(config.razorpay.webhookSecret) ? null : config.razorpay.webhookSecret;
}

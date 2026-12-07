/**
 * Minimal Brevo transactional email client (POST https://api.brevo.com/v3/smtp/email).
 *
 * - Plain HTTPS through axios (already a backend dependency); no Brevo SDK.
 * - The API key goes only into the `api-key` request header. It is never logged, returned or stored.
 * - Errors are reduced to a fixed code; Brevo's own error text never leaves this module, because it
 *   can echo request details.
 * - Automated tests can never reach Brevo: under the test runner only an injected transport is used.
 */
import axios from 'axios';
import { config } from '../config/index.js';

const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';
const REQUEST_TIMEOUT_MS = 10000;

/**
 * Why an email was not accepted. `definitelyNotSent` is false only when Brevo may have accepted the
 * email even though we did not see the answer (timeout): such an email must not be sent again.
 */
export class BrevoEmailError extends Error {
  constructor(code, { definitelyNotSent = true, httpStatus = null } = {}) {
    super(code);
    this.name = 'BrevoEmailError';
    this.code = code;
    this.definitelyNotSent = definitelyNotSent;
    this.httpStatus = httpStatus;
  }
}

const looksUnset = (value) => !value || /placeholder|your_|changeme|^x+$/i.test(String(value));

const defaultTransport = async ({ url, headers, data }) => {
  const res = await axios({ method: 'post', url, headers, data, timeout: REQUEST_TIMEOUT_MS });
  return { status: res.status, data: res.data };
};
let transport = defaultTransport;

export function __setBrevoTransportForTests(fn) {
  transport = fn || defaultTransport;
}

// node --test marks every test process with NODE_TEST_CONTEXT; backend/.env may hold a real key.
const underTestRunner = () => process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);

/** True when an email can actually be handed to Brevo. */
export function isBrevoEmailConfigured() {
  if (config.brevo.emailEnabled !== true) return false;
  if (looksUnset(config.brevo.apiKey) || !config.brevo.senderEmail) return false;
  if (transport === defaultTransport && underTestRunner()) return false;
  return true;
}

function classifyFailure(err) {
  const status = err?.response?.status;
  if (status === 401 || status === 403) return new BrevoEmailError('INVALID_CREDENTIALS', { httpStatus: status });
  if (status === 429) return new BrevoEmailError('PROVIDER_RATE_LIMITED', { httpStatus: status });
  if (status >= 400 && status < 500) return new BrevoEmailError('PROVIDER_REJECTED', { httpStatus: status });
  if (status >= 500) return new BrevoEmailError('PROVIDER_UNAVAILABLE', { httpStatus: status });
  // No HTTP answer. A timeout may come after Brevo accepted the email; a refused or unresolved
  // connection never reached it.
  if (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || /timeout/i.test(err?.message || '')) {
    return new BrevoEmailError('PROVIDER_TIMEOUT', { definitelyNotSent: false });
  }
  return new BrevoEmailError('PROVIDER_UNREACHABLE');
}

/**
 * Sends one transactional email. Resolves to { providerMessageId } once Brevo has accepted it
 * (HTTP 201 with a messageId); otherwise throws a BrevoEmailError.
 */
export async function sendTransactionalEmail({ to, subject, htmlContent, textContent, tags = [] }) {
  if (!isBrevoEmailConfigured()) throw new BrevoEmailError('NOT_CONFIGURED');

  let res;
  try {
    res = await transport({
      url: BREVO_SEND_URL,
      headers: { 'api-key': config.brevo.apiKey, 'content-type': 'application/json', accept: 'application/json' },
      data: {
        sender: { email: config.brevo.senderEmail, name: config.brevo.senderName },
        to: [{ email: to.email, ...(to.name ? { name: to.name } : {}) }],
        subject,
        htmlContent,
        textContent,
        ...(tags.length ? { tags } : {}),
      },
    });
  } catch (err) {
    throw classifyFailure(err);
  }

  if (res?.status >= 300) throw classifyFailure({ response: { status: res.status } });
  const providerMessageId = res?.data?.messageId;
  if (res?.status !== 201 || typeof providerMessageId !== 'string' || !providerMessageId) {
    // A 2xx without a message id is not a confirmed acceptance.
    throw new BrevoEmailError('PROVIDER_UNCONFIRMED', { definitelyNotSent: false, httpStatus: res?.status ?? null });
  }
  return { providerMessageId };
}

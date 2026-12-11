// Display helpers shared by the merchant console. Raw API values stay untouched;
// these only decide how they read on screen.

const ACTION_LABELS = {
  send_recovery_message: 'Recovery link',
  schedule_retry: 'Scheduled retry',
  attempt_recovery: 'Instant retry',
  escalate_to_human: 'Escalate to human',
  log_outcome: 'Close case',
  RETRY_WITH_DISCOUNT: 'Retry with discount',
  SWITCH_GATEWAY: 'Switch gateway',
  SCHEDULE_RETRY: 'Scheduled retry',
  REQUEST_NEW_PAYMENT_METHOD: 'Request new payment method',
  OFFER_ALTERNATIVE_GATEWAY: 'Offer alternative gateway',
};

export const REASON_LABELS = {
  card_expired: 'Card expired',
  insufficient_funds: 'Insufficient funds',
  high_risk_fraud: 'Suspected fraud',
  bank_outage: 'Bank outage',
  network_timeout: 'Network timeout',
  authentication_failed: 'Authentication failed',
  payment_gateway_down: 'Gateway down',
  do_not_honor: 'Do not honor',
};

export function humanize(value) {
  if (!value) return '';
  const text = String(value)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.]+/g, ' ')
    .trim()
    .toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function actionLabel(action) {
  if (!action) return '—';
  return ACTION_LABELS[action] || humanize(action);
}

const CHANNEL_NAMES = { email: 'email', sms: 'SMS', whatsapp: 'WhatsApp' };

// What the email provider did with a recovery-link email (output.delivery of send_recovery_message).
const EMAIL_DELIVERY_TEXT = {
  accepted: 'email accepted for delivery',
  sending: 'email delivery not confirmed',
  unconfirmed: 'email delivery not confirmed',
  rejected: 'the email could not be sent',
  failed: 'the email could not be sent',
  not_configured: 'no email was sent (email delivery is not set up)',
};

/**
 * How to describe an action that ran: `${prefix}${label}${suffix}` (label is the emphasised part).
 * `result` is the action's output. For send_recovery_message the link is always "created"; whether
 * the email went out comes only from the provider's answer (result.delivery), never from the channel.
 */
export function executedActionParts(toolName, result = {}) {
  const channel = result?.channel;
  if (toolName === 'send_recovery_message') {
    const delivery = result?.delivery;
    let suffix = '';
    if (delivery?.status) {
      const text = delivery.status === 'skipped'
        ? (delivery.reason === 'SIMULATED_RECIPIENT_NOT_ALLOWED' ? 'no email was sent (simulated payment)' : 'no email was sent')
        : EMAIL_DELIVERY_TEXT[delivery.status] || 'email status unknown';
      suffix = ` · ${text}`;
    } else if (channel) {
      // Recorded before email delivery existed: nothing was sent.
      suffix = ` · no ${CHANNEL_NAMES[channel] || channel} message was sent`;
    }
    return { prefix: '', label: 'Recovery link created', suffix };
  }
  return { prefix: 'Ran ', label: actionLabel(toolName), suffix: channel ? ` over ${channel}` : '' };
}

export function reasonLabel(reason) {
  if (!reason) return 'Unknown';
  return REASON_LABELS[reason] || humanize(reason);
}

const METHOD_LABELS = {
  card: 'Card',
  upi: 'UPI',
  netbanking: 'Net banking',
  subscription_mandate: 'Subscription mandate',
};

export function methodLabel(method) {
  if (!method) return '—';
  return METHOD_LABELS[method] || humanize(method);
}

export function formatMoney(amount, currency = 'INR', { decimals = 0 } = {}) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return '—';
  try {
    return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
      style: 'currency',
      currency: currency || 'INR',
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    }).format(value);
  } catch {
    return `${currency} ${value.toFixed(decimals)}`;
  }
}

// Exact amount, paise / cents shown only when present: the same rule Ask RecoverIQ uses
// (backend/services/ask/analytics.service.js formatAmount; a backend test checks they agree), so
// the dashboard and Ask RecoverIQ print identical figures.
const amountFormatter = (value, currency) =>
  new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: 2,
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
  });

export function formatAmount(amount, currency = 'INR') {
  const value = Number(amount) || 0;
  try {
    return amountFormatter(value, currency).format(value);
  } catch {
    return `${currency} ${value.toFixed(2)}`;
  }
}

// formatAmount for a line that already shows the currency code next to the amount. Symbols stay
// ("₹12,34,567.50", "$40", "CA$12"); where the locale has no symbol and would print the code
// itself ("AED 33,120.25"), the code is left out so it is not shown twice ("33,120.25").
// Grouping and decimals are exactly formatAmount's.
export function formatAmountBesideCode(amount, currency = 'INR') {
  const value = Number(amount) || 0;
  try {
    const parts = amountFormatter(value, currency).formatToParts(value);
    const codeOnly = parts.some((p) => p.type === 'currency' && p.value === currency);
    if (!codeOnly) return parts.map((p) => p.value).join('');
    return parts
      .filter((p) => p.type !== 'currency' && !(p.type === 'literal' && !p.value.trim()))
      .map((p) => p.value)
      .join('');
  } catch {
    return value.toFixed(2); // formatAmount's fallback is "<code> <value>"; the code is beside it
  }
}

export function shortId(id, length = 8) {
  return id ? String(id).slice(0, length) : '—';
}

export function relativeTime(timestamp, now = Date.now()) {
  if (!timestamp) return '—';
  const then = new Date(timestamp).getTime();
  if (!Number.isFinite(then)) return '—';
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(then).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

export function formatDateTime(timestamp) {
  if (!timestamp) return '—';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function formatTime(timestamp) {
  if (!timestamp) return '—';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

// The noun that goes with a count: 1 payment, 0 payments, 2 payments. Anything other than exactly
// one (including a count that is still loading) takes the plural.
export function plural(count, singular, pluralForm = `${singular}s`) {
  return Number(count) === 1 ? singular : pluralForm;
}

// A count with its noun, for running text and screen-reader titles: "1 payment", "0 cases",
// "1,500 payments". A count that is not a number yet shows a dash ("— payments").
export function countLabel(count, singular, pluralForm = `${singular}s`) {
  const n = typeof count === 'number' ? count : Number(count);
  const shown = count !== null && count !== undefined && count !== '' && Number.isFinite(n) ? n.toLocaleString('en-IN') : '—';
  return `${shown} ${plural(count, singular, pluralForm)}`;
}

// The verified payment to show as the case's "Payment recovered" step: only for a recovered payment
// that has a provider-confirmed paidAt (the recovery link's creation time is never a payment time).
export function verifiedRecoveryPayment(transaction = {}, recoveredPayment = null) {
  return transaction?.status === 'recovered' && recoveredPayment?.paidAt ? recoveredPayment : null;
}

export function toScore(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function scoreTone(score) {
  if (score === null) return 'muted';
  if (score >= 0.7) return 'signal';
  if (score >= 0.4) return 'hold';
  return 'stop';
}

const TERMINAL_TX = new Set(['recovered', 'abandoned']);

// A case waits on a human only while its decision is still pending AND its
// payment is still open. Cases that were approved, modified or rejected are not
// pending, and neither is a stale case whose payment another case already
// recovered (the backend refuses to act on those).
export function isAwaitingReview(decision = {}, transaction = {}) {
  return decision?.status === 'pending_review' && !TERMINAL_TX.has(transaction?.status);
}

// One plain-language outcome per case, combining the decision with what
// actually happened to the payment.
export function deriveOutcome(decision = {}, transaction = {}) {
  const txStatus = transaction?.status;
  const status = decision.status;
  const action = decision.finalAction || decision.recommendedAction;

  if (txStatus === 'recovered') return { key: 'recovered', label: 'Recovered', tone: 'signal' };
  if (txStatus === 'abandoned') return { key: 'closed', label: 'Closed', tone: 'muted' };
  if (status === 'pending_review') return { key: 'review', label: 'Needs review', tone: 'hold' };
  if (status === 'blocked') return { key: 'blocked', label: 'Blocked', tone: 'stop' };
  if (status === 'failed') return { key: 'failed', label: 'Failed', tone: 'stop' };
  if (txStatus === 'escalated' || action === 'escalate_to_human') {
    return { key: 'escalated', label: 'Escalated', tone: 'hold' };
  }
  if (txStatus === 'abandoned') return { key: 'closed', label: 'Closed', tone: 'muted' };
  if (action === 'send_recovery_message') return { key: 'progress', label: 'Recovery link created', tone: 'neutral' };
  if (action === 'schedule_retry') return { key: 'progress', label: 'Retry scheduled', tone: 'neutral' };
  return { key: 'progress', label: 'In progress', tone: 'neutral' };
}

// The one outcome classification every count uses: the Overview card, the Cases tabs and the
// backend summary (backend/db/queries/dashboard.queries.js OUTCOME_GROUP_SQL, kept identical
// and checked by a backend test). Each case lands in exactly one group.
export const OUTCOME_GROUPS = ['recovered', 'progress', 'review', 'stopped', 'closed'];

export function outcomeGroup(decision = {}, transaction = {}) {
  const { key } = deriveOutcome(decision, transaction);
  if (key === 'recovered' || key === 'review' || key === 'closed') return key;
  if (key === 'blocked' || key === 'failed') return 'stopped';
  // Escalated cases sit with the support team, link-sent and retry-scheduled cases are waiting
  // on the customer or the scheduler: all in progress.
  return 'progress';
}

// Search + policy filter used by the cases table. Counts shown next to the filters are taken
// from exactly this matching set, so a number always equals the rows it stands for.
export function filterCases(cases = [], { search = '', policy = 'ALL' } = {}) {
  const q = search.trim().toLowerCase();
  return cases.filter((item) => {
    const dec = item.decision || {};
    const txn = item.transaction || {};
    const cust = item.customer || {};
    if (policy !== 'ALL' && (dec.guardrailResult || '').toUpperCase() !== policy) return false;
    if (!q) return true;
    return [dec.id, txn.id, txn.failureReason, reasonLabel(txn.failureReason), cust.name, cust.email]
      .filter(Boolean)
      .some((field) => String(field).toLowerCase().includes(q));
  });
}

export function countByOutcome(cases = []) {
  const out = { all: cases.length, ...Object.fromEntries(OUTCOME_GROUPS.map((g) => [g, 0])) };
  for (const item of cases) out[outcomeGroup(item.decision, item.transaction)] += 1;
  return out;
}

/**
 * Answers analytical Ask RecoverIQ questions from PostgreSQL.
 *
 * Every figure in an answer is read from the database, scoped to the caller's merchant. Nothing is
 * estimated or generated: if the database says zero, the answer says zero.
 *
 * Every metric comes from the dashboard summary (db/queries/dashboard.queries.js): the same
 * aggregation GET /api/dashboard/summary returns, over the complete dataset, with cases and unique
 * payments counted separately, money summed once per payment and never across currencies. That
 * file holds the definitions (blocked cases, human review rate, failure reasons, outcome groups),
 * so Ask RecoverIQ and the dashboard cannot drift apart.
 */
import { getDashboardSummary } from '../../db/queries/dashboard.queries.js';

// Display labels for failure reasons; identical to frontend/src/lib/format.js (a test checks), so
// a search for "Suspected fraud" finds the same cases on the server as it did in the browser.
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

export function reasonLabel(code) {
  if (!code || code === 'unknown') return 'Unknown (not recorded)';
  if (REASON_LABELS[code]) return REASON_LABELS[code];
  const text = String(code).replace(/[_.]+/g, ' ').trim().toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function formatAmount(amount, currency = 'INR') {
  const value = Number(amount) || 0;
  try {
    return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: 2,
      minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    }).format(value);
  } catch {
    return `${currency} ${value.toFixed(2)}`;
  }
}

const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;
const isAre = (n) => (n === 1 ? 'is' : 'are');

function periodPhrase(period) {
  return period ? period.label : 'across all time';
}

export const SUPPORTED_METRICS = [
  'revenue_recovered',
  'cases_evaluated',
  'failed_payments',
  'recovery_rate',
  'at_risk',
  'pending_review',
  'recovery_outcomes',
  'blocked',
  'human_review_rate',
  'top_failure_reasons',
  'overview',
];

// Failure reasons listed by name in an answer; the rest are summarised in one line.
const REASONS_IN_ANSWER = 5;

const OUTCOME_LABELS = {
  recovered: 'Recovered',
  progress: 'In progress',
  review: 'Needs review',
  stopped: 'Blocked',
  closed: 'Closed',
};

// Money per currency from the summary's byCurrency rows. Different currencies are listed side by
// side ("₹2,000 and $40") and never added into one figure.
function moneyPerCurrency(byCurrency, key) {
  const rows = byCurrency || [];
  if (!rows.length) return formatAmount(0, 'INR');
  return rows.map((r) => formatAmount(r[key], r.currency)).join(' and ');
}

function withTotalAmount(byCurrency) {
  return (byCurrency || []).map((r) => ({
    ...r,
    totalAmount: Math.round((r.recoveredAmount + r.openAmount + r.closedAmount) * 100) / 100,
  }));
}

const currencyNote = (summary) =>
  (summary.revenue.byCurrency.length > 1 ? ' Amounts are shown per currency and are not added together.' : '');

const listParts = (parts) => parts.filter(Boolean).join(', ');
const n = (v) => v.toLocaleString('en-IN');

function blockedAnswer(sum, when) {
  const b = sum.blocked;
  const cases = sum.cases.total;
  if (!b.cases) return `**0 cases** of ${n(cases)} ${when} were blocked.`;
  const stages = listParts([
    b.byStage.policy && `${n(b.byStage.policy)} by the policy engine when the case was evaluated`,
    b.byStage.approvalRecheck && `${n(b.byStage.approvalRecheck)} when the policy was re-checked on approval`,
    b.byStage.executionGate && `${n(b.byStage.executionGate)} by the final execution gate (kill switch or retry cooldown)`,
    b.byStage.other && `${n(b.byStage.other)} at another stage`,
  ]);
  const settled = b.onRecoveredPayments + b.onClosedPayments;
  return `**${plural(b.cases, 'case')}** of ${n(cases)} ${when} ${b.cases === 1 ? 'was' : 'were'} blocked (${b.caseRate}% of cases), ` +
    `on ${plural(b.payments, 'unique payment')}: ${stages}.` +
    (settled
      ? ` ${n(settled)} of them ${settled === 1 ? 'is' : 'are'} on payments that were settled anyway (${n(b.onRecoveredPayments)} recovered by another case, ` +
        `${n(b.onClosedPayments)} closed), so the dashboard's "Blocked" outcome, which counts blocked or failed cases on payments still open, ` +
        `shows ${plural(sum.outcomes.stopped, 'case')}.`
      : '');
}

function humanReviewAnswer(sum, when) {
  const hr = sum.humanReview;
  const o = hr.outcomes;
  if (!hr.cases.routed) {
    return `**0%** of cases ${when} went to human review (0 of ${plural(hr.cases.total, 'case')}): the policy engine did not require approval for any case.`;
  }
  const outcomes = listParts([
    `${n(o.awaiting)} still awaiting a reviewer`,
    o.approved && `${n(o.approved)} approved`,
    o.modified && `${n(o.modified)} approved with changes`,
    o.rejected && `${n(o.rejected)} rejected`,
    o.blocked && `${n(o.blocked)} blocked when the policy was re-checked on approval`,
    o.superseded && `${n(o.superseded)} closed because the payment was settled by another case`,
    o.staleOnSettledPayments && `${n(o.staleOnSettledPayments)} still pending on payments already settled (no longer actionable)`,
    o.other && `${n(o.other)} in another state`,
  ]);
  return `**${hr.cases.rate}%** of cases ${when} went to human review: ${n(hr.cases.routed)} of ${plural(hr.cases.total, 'case')} ` +
    `needed approval from the policy engine. By payment, ${hr.payments.rate}% (${n(hr.payments.routed)} of ${plural(hr.payments.total, 'unique payment')}) ` +
    `had at least one such case. Of those cases: ${outcomes}.` +
    (hr.decidedByReviewer
      ? ` Reviewers acted on ${plural(hr.decidedByReviewer, 'case')}; ${hr.approvalRate}% went ahead (approved or approved with changes).`
      : '');
}

function failureReasonsAnswer(sum, when) {
  const rows = sum.failureReasons;
  if (!rows.length) return `No failed payments were recorded ${when}.`;
  const shown = rows.slice(0, REASONS_IN_ANSWER);
  const rest = rows.slice(REASONS_IN_ANSWER);
  const recoveredMoney = (r) => r.byCurrency.filter((c) => c.recoveredPayments).map((c) => formatAmount(c.recoveredAmount, c.currency)).join(' and ');
  const list = shown
    .map((r, i) => `${i + 1}. ${reasonLabel(r.reason)}: ${plural(r.payments, 'payment')}, ${plural(r.cases, 'case')}, ` +
      `${r.byCurrency.map((c) => formatAmount(c.amount, c.currency)).join(' and ')} ` +
      `(${n(r.recoveredPayments)} recovered${r.recoveredPayments ? `, ${recoveredMoney(r)}` : ''})`)
    .join('\n');
  const more = rest.length
    ? `\n${plural(rest.length, 'other reason')}: ${plural(rest.reduce((a, r) => a + r.payments, 0), 'payment')}, ${plural(rest.reduce((a, r) => a + r.cases, 0), 'case')}.`
    : '';
  return `Most common failure reasons ${when}, across ${plural(sum.payments.total, 'failed payment')} and ${plural(sum.cases.total, 'case')} ` +
    `(money once per payment):\n${list}${more}${currencyNote(sum)}`;
}

function composeFromSummary(metric, sum, when, period) {
  const cases = sum.cases.total;
  const payments = sum.payments.total;
  const byCur = sum.revenue.byCurrency;
  const recovered = sum.payments.recovered;
  const open = sum.payments.open;

  switch (metric) {
    case 'revenue_recovered':
      return `Recovered revenue ${when}: **${moneyPerCurrency(byCur, 'recoveredAmount')}** from ${plural(recovered, 'recovered payment')}, ` +
        `each payment counted once (${plural(sum.outcomes.recovered, 'case')} belong to those payments). ` +
        `That is out of ${plural(payments, 'failed payment')} and ${plural(cases, 'case')} evaluated.${currencyNote(sum)}`;
    case 'cases_evaluated':
      return `**${plural(cases, 'case')}** ${cases === 1 ? 'was' : 'were'} evaluated ${when}, on ${plural(payments, 'unique payment')}. ` +
        'A payment can carry more than one case (for example a scheduled retry or a replayed event), so the two numbers can differ.';
    case 'failed_payments':
      return `**${plural(payments, 'payment')}** failed ${when}, worth ${moneyPerCurrency(withTotalAmount(byCur), 'totalAmount')} in total ` +
        `(${plural(cases, 'case')} opened on them). ${recovered.toLocaleString('en-IN')} ${recovered === 1 ? 'has' : 'have'} since been recovered, ` +
        `${sum.payments.closed.toLocaleString('en-IN')} closed, and ${open.toLocaleString('en-IN')} ${isAre(open)} still open.${currencyNote(sum)}`;
    case 'recovery_rate':
      return `Recovery rate ${when}: **${sum.recoveryRate.payments}%** of payments. ${recovered.toLocaleString('en-IN')} of ${plural(payments, 'failed payment')} ` +
        `were recovered, worth ${moneyPerCurrency(byCur, 'recoveredAmount')}. Counted by case instead, ${sum.recoveryRate.cases}% of ` +
        `${plural(cases, 'case')} belong to a recovered payment.${currencyNote(sum)}`;
    case 'at_risk':
      return `**${moneyPerCurrency(byCur, 'openAmount')}** is still at risk ${when}, across ${plural(open, 'payment')} awaiting recovery ` +
        `(not yet recovered or closed).${currencyNote(sum)}`;
    case 'pending_review': {
      const n = sum.pendingReview.cases;
      const stale = sum.pendingReview.staleCasesOnSettledPayments;
      return `**${plural(n, 'case')}** ${isAre(n)} waiting for a reviewer${period ? ` among payments from ${period.label}` : ' right now'}, ` +
        `on ${plural(sum.pendingReview.payments, 'unique payment')}.` +
        (stale ? ` ${plural(stale, 'older pending case')} on payments that were already settled ${isAre(stale)} not counted; they can no longer run.` : '');
    }
    case 'recovery_outcomes': {
      if (!cases) return `No cases were recorded ${when}.`;
      const list = Object.entries(sum.outcomes)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([key, n], i) => `${i + 1}. ${OUTCOME_LABELS[key]}: ${plural(n, 'case')} (${pct(n, cases)}%)`)
        .join('\n');
      return `Most common outcomes ${when}, across ${plural(cases, 'case')} on ${plural(payments, 'unique payment')}:\n${list}\n` +
        `By payment: ${recovered.toLocaleString('en-IN')} recovered, ${open.toLocaleString('en-IN')} still open, ${sum.payments.closed.toLocaleString('en-IN')} closed.`;
    }
    case 'blocked':
      return blockedAnswer(sum, when);
    case 'human_review_rate':
      return humanReviewAnswer(sum, when);
    case 'top_failure_reasons':
      return failureReasonsAnswer(sum, when);
    case 'overview':
    default:
      return `Recovery summary ${when}: ${plural(payments, 'failed payment')} (${plural(cases, 'case')} evaluated). ` +
        `**${moneyPerCurrency(byCur, 'recoveredAmount')}** recovered from ${plural(recovered, 'payment')} ` +
        `(${sum.recoveryRate.payments}% recovery rate). ${moneyPerCurrency(byCur, 'openAmount')} still at risk. ` +
        `${plural(sum.blocked.cases, 'case')} blocked, ` +
        `${plural(sum.pendingReview.cases, 'case')} awaiting review.${currencyNote(sum)}`;
  }
}

function compose(metric, data, period) {
  return composeFromSummary(metric, data.summary, periodPhrase(period), period);
}

// The figures behind a metric that only the summary's extra sections hold, for the evidence trail.
function metricDetail(metric, sum) {
  if (metric === 'blocked' || metric === 'overview') {
    const b = sum.blocked;
    return `Blocked cases (case status blocked, any payment): ${b.cases} on ${b.payments} payments; ` +
      `by stage: policy ${b.byStage.policy}, approval re-check ${b.byStage.approvalRecheck}, execution gate ${b.byStage.executionGate}, other ${b.byStage.other}; ` +
      `on recovered payments ${b.onRecoveredPayments}, closed ${b.onClosedPayments}, open ${b.onOpenPayments}.`;
  }
  if (metric === 'human_review_rate') {
    const hr = sum.humanReview;
    const o = hr.outcomes;
    return `Human review (policy required approval): ${hr.cases.routed} of ${hr.cases.total} cases (${hr.cases.rate}%), ` +
      `${hr.payments.routed} of ${hr.payments.total} payments (${hr.payments.rate}%). Outcomes: awaiting ${o.awaiting}, approved ${o.approved}, ` +
      `modified ${o.modified}, rejected ${o.rejected}, blocked on re-check ${o.blocked}, superseded ${o.superseded}, ` +
      `stale on settled payments ${o.staleOnSettledPayments}, other ${o.other}; went ahead ${hr.approvalRate}% of ${hr.decidedByReviewer} reviewer decisions.`;
  }
  if (metric === 'top_failure_reasons') {
    const list = sum.failureReasons
      .map((r) => `${r.reason}: ${r.payments} payments, ${r.cases} cases, ${r.recoveredPayments} recovered (` +
        `${r.byCurrency.map((c) => `${c.currency} ${c.amount} total, ${c.recoveredAmount} recovered`).join('; ')})`)
      .join(' | ');
    return `Failure reasons (missing = unknown): ${list || 'none'}.`;
  }
  return '';
}

function evidenceFor(metric, data, period) {
  const scope = period ? `${period.label} (payments from ${period.since.toISOString()}${period.until ? ` to ${period.until.toISOString()}` : ''})` : 'all time';
  const items = [];
  const sum = data.summary;

  if (sum) {
    const perCurrency = sum.revenue.byCurrency.length
      ? sum.revenue.byCurrency.map((r) => `${r.currency}: ${r.payments} payments, ${r.recoveredPayments} recovered (${formatAmount(r.recoveredAmount, r.currency)}), ` +
          `${r.openPayments} open (${formatAmount(r.openAmount, r.currency)}), ${r.closedPayments} closed (${formatAmount(r.closedAmount, r.currency)})`).join('; ')
      : 'no payments';
    const o = sum.outcomes;
    items.push({
      stage: 'sql_analytics',
      ruleId: 'dashboard_summary',
      source: 'dashboard_summary',
      generatedAt: sum.generatedAt,
      timestamp: sum.generatedAt,
      detail: `Dashboard summary over the complete dataset, ${scope}, generated ${sum.generatedAt}: ${sum.cases.total} cases on ` +
        `${sum.cases.uniquePayments} unique payments. ${perCurrency}. Money counted once per payment. ` +
        `Awaiting review: ${sum.pendingReview.cases} cases on ${sum.pendingReview.payments} payments. ` +
        `Case outcomes: ${o.recovered} recovered, ${o.progress} in progress, ${o.review} needs review, ${o.stopped} blocked or failed on open payments, ${o.closed} closed.` +
        (metricDetail(metric, sum) ? ` ${metricDetail(metric, sum)}` : ''),
    });
  }
  return items.map((item) => ({ ...item, metric }));
}

/**
 * @param {{ metric: string, period: object|null, merchantId: string }} input
 * @returns {Promise<{ answer: string, evidence: Array, isGrounded: boolean, figures: Object }>}
 */
export async function answerAnalyticsQuestion({ metric, period = null, merchantId }) {
  const known = SUPPORTED_METRICS.includes(metric) ? metric : 'overview';
  // The function behind GET /api/dashboard/summary; it refuses to run without a merchant.
  const data = { summary: await getDashboardSummary({ merchantId }, { since: period?.since || null, until: period?.until || null }) };
  return {
    answer: compose(known, data, period),
    evidence: evidenceFor(known, data, period),
    isGrounded: true,
    figures: data,
  };
}

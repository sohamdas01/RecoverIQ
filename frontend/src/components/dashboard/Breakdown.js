import React from 'react';
import { actionLabel, countLabel, formatMoney, plural, reasonLabel } from '@/lib/format';

// Missing or blank failure reasons arrive from the backend as 'unknown' (dashboard summary).
const failureReasonLabel = (code) => (!code || code === 'unknown' ? 'Unknown (not recorded)' : reasonLabel(code));

// Money per currency, never added across currencies: "₹2,000 · $40".
const moneyList = (byCurrency, key) => byCurrency.map((c) => formatMoney(c[key], c.currency)).join(' · ');

function mergeCurrencies(rows) {
  const map = new Map();
  for (const row of rows) {
    for (const c of row.byCurrency) {
      const acc = map.get(c.currency) || { currency: c.currency, payments: 0, recoveredPayments: 0, amount: 0, recoveredAmount: 0 };
      acc.payments += c.payments;
      acc.recoveredPayments += c.recoveredPayments;
      acc.amount += c.amount;
      acc.recoveredAmount += c.recoveredAmount;
      map.set(c.currency, acc);
    }
  }
  return [...map.values()].sort((a, b) => b.payments - a.payments || a.currency.localeCompare(b.currency));
}

// Keep the biggest reasons and fold the rest into one "Other" row, so the list always adds up to
// every payment and case in the summary.
function foldReasons(rows, limit) {
  if (rows.length <= limit) return rows;
  const head = rows.slice(0, limit - 1);
  const tail = rows.slice(limit - 1);
  return [
    ...head,
    {
      reason: '__other',
      members: tail.map((r) => failureReasonLabel(r.reason)),
      cases: tail.reduce((a, r) => a + r.cases, 0),
      payments: tail.reduce((a, r) => a + r.payments, 0),
      recoveredPayments: tail.reduce((a, r) => a + r.recoveredPayments, 0),
      byCurrency: mergeCurrencies(tail),
    },
  ];
}

/**
 * Why payments failed, over the merchant's complete dataset (GET /api/dashboard/summary
 * `failureReasons`, the same figures Ask RecoverIQ answers from). Payments and cases are counted
 * separately; money is per payment and per currency.
 */
export function FailureReasonBreakdown({ summary = null, loading = false, limit = 6 }) {
  const reasons = summary?.failureReasons || [];
  const rows = foldReasons(reasons, limit);
  const max = Math.max(1, ...rows.map((row) => row.payments));
  const totals = mergeCurrencies(reasons);
  const nameOf = (row) => (row.reason === '__other' ? `Other (${row.members.length})` : failureReasonLabel(row.reason));

  return (
    <section className="rounded-2xl border border-line bg-ink-raised p-6">
      <h2 className="font-display text-2xl tracking-tight text-paper">Why payments failed</h2>
      <p className="mt-1 text-xs text-muted">
        Every failed payment by decline reason, with how many came back. Amounts are counted once per payment.
      </p>

      {!summary ? (
        <p className="mt-8 text-sm text-muted">{loading ? 'Loading…' : 'Totals are not available right now.'}</p>
      ) : rows.length === 0 ? (
        <p className="mt-8 text-sm text-muted">No cases yet.</p>
      ) : (
        <ul className="mt-6 space-y-4">
          {rows.map((row) => {
            const rate = Math.round((row.recoveredPayments / row.payments) * 100);
            const money = moneyList(row.byCurrency, 'amount');
            return (
              <li
                key={row.reason}
                title={`${row.reason === '__other' ? row.members.join(', ') : nameOf(row)}: ${countLabel(row.payments, 'payment')}, ${countLabel(row.cases, 'case')}, ${money}, ${row.recoveredPayments} recovered`}
              >
                <div className="flex items-baseline justify-between gap-3 text-sm">
                  <span className={`truncate ${row.reason === '__other' ? 'text-muted' : 'text-paper'}`}>{nameOf(row)}</span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted">
                    <span className="text-paper">{row.payments}</span> {plural(row.payments, 'payment')} · {countLabel(row.cases, 'case')} · {money}
                  </span>
                </div>
                <div className="mt-2 flex items-center gap-3">
                  <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-line" aria-hidden="true">
                    <span className="absolute inset-y-0 left-0 rounded-full bg-paper/40" style={{ width: `${(row.payments / max) * 100}%` }} />
                    <span
                      className="absolute inset-y-0 left-0 rounded-full bg-signal"
                      style={{ width: `${(row.recoveredPayments / max) * 100}%` }}
                    />
                  </div>
                  <span className="w-24 shrink-0 whitespace-nowrap text-right text-[11px] text-muted">
                    <span className="tabular-nums text-paper/85">{rate}%</span> recovered
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line pt-4 text-[11px] text-muted">
        <span className="flex items-center gap-2"><span aria-hidden="true" className="size-2 rounded-sm bg-paper/40" />Failed payments</span>
        <span className="flex items-center gap-2"><span aria-hidden="true" className="size-2 rounded-sm bg-signal" />Recovered</span>
        {summary && reasons.length > 0 && (
          <span className="ml-auto font-mono tabular-nums">
            Total <span className="text-paper">{summary.payments.total}</span> {plural(summary.payments.total, 'payment')} ·{' '}
            {countLabel(summary.cases.total, 'case')} ·{' '}
            {moneyList(totals, 'amount')}
          </span>
        )}
      </div>
    </section>
  );
}

// Cases are counted per case, but money once per payment: two cases on the same
// payment must not double its amount (same rule as the overview card).
function aggregate(cases, keyOf) {
  const rows = new Map();
  const seenPayments = new Set();
  for (const item of cases) {
    const key = keyOf(item) || 'unknown';
    const row = rows.get(key) || { key, count: 0, amount: 0, recovered: 0 };
    row.count += 1;
    if (item.transaction?.status === 'recovered') row.recovered += 1;
    const paymentId = item.transaction?.id;
    if (!paymentId || !seenPayments.has(paymentId)) {
      if (paymentId) seenPayments.add(paymentId);
      row.amount += Number(item.transaction?.amount) || 0;
    }
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.count - a.count);
}

// Keep the biggest rows and fold the rest into one "Other" row, so the list
// always adds up to every case in view.
function foldTail(rows, limit, label) {
  if (rows.length <= limit) return rows;
  const head = rows.slice(0, limit - 1);
  const tail = rows.slice(limit - 1);
  const other = tail.reduce(
    (acc, row) => ({ ...acc, count: acc.count + row.count, amount: acc.amount + row.amount, recovered: acc.recovered + row.recovered }),
    { key: '__other', count: 0, amount: 0, recovered: 0, members: tail.map((row) => label(row.key)) }
  );
  return [...head, other];
}

const VIEWS = {
  action: {
    title: 'What the agents chose',
    note: (n) => `Recovery action taken per case, with how many came back. Latest ${countLabel(n, 'case')}.`,
    keyOf: (item) => item.decision?.finalAction || item.decision?.recommendedAction,
    label: actionLabel,
  },
};

/**
 * A breakdown of the cases loaded on the page (the latest ones, not the complete dataset). Used
 * for the agents' actions; failure reasons use FailureReasonBreakdown over the full summary.
 */
export default function Breakdown({ cases = [], view = 'action', limit = 6 }) {
  const config = VIEWS[view] || VIEWS.action;
  const rows = foldTail(aggregate(cases, config.keyOf), limit, config.label);
  const max = Math.max(1, ...rows.map((row) => row.count));
  // Amounts are only shown when every case in view is in one currency: never add currencies.
  const currencies = new Set(cases.map((c) => c.transaction?.currency || 'INR'));
  const currency = currencies.size === 1 ? [...currencies][0] : null;
  const totalAmount = rows.reduce((sum, row) => sum + row.amount, 0);
  const nameOf = (row) => (row.key === '__other' ? `Other (${row.members.length})` : config.label(row.key));

  return (
    <section className="rounded-2xl border border-line bg-ink-raised p-6">
      <h2 className="font-display text-2xl tracking-tight text-paper">{config.title}</h2>
      <p className="mt-1 text-xs text-muted">{config.note(cases.length)}</p>

      {rows.length === 0 ? (
        <p className="mt-8 text-sm text-muted">No cases yet.</p>
      ) : (
        <ul className="mt-6 space-y-4">
          {rows.map((row) => {
            const rate = Math.round((row.recovered / row.count) * 100);
            return (
              <li
                key={row.key}
                title={`${row.key === '__other' ? row.members.join(', ') : nameOf(row)}: ${countLabel(row.count, 'case')}${currency ? `, ${formatMoney(row.amount, currency)}` : ''}, ${row.recovered} recovered`}
              >
                <div className="flex items-baseline justify-between gap-3 text-sm">
                  <span className={`truncate ${row.key === '__other' ? 'text-muted' : 'text-paper'}`}>{nameOf(row)}</span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted">
                    <span className="text-paper">{row.count}</span>
                    {currency ? ` · ${formatMoney(row.amount, currency)}` : ` ${plural(row.count, 'case')}`}
                  </span>
                </div>
                <div className="mt-2 flex items-center gap-3">
                  <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-line" aria-hidden="true">
                    <span className="absolute inset-y-0 left-0 rounded-full bg-paper/40" style={{ width: `${(row.count / max) * 100}%` }} />
                    <span
                      className="absolute inset-y-0 left-0 rounded-full bg-signal"
                      style={{ width: `${(row.recovered / max) * 100}%` }}
                    />
                  </div>
                  <span className="w-24 shrink-0 whitespace-nowrap text-right text-[11px] text-muted">
                    <span className="tabular-nums text-paper/85">{rate}%</span> recovered
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line pt-4 text-[11px] text-muted">
        <span className="flex items-center gap-2"><span aria-hidden="true" className="size-2 rounded-sm bg-paper/40" />All cases</span>
        <span className="flex items-center gap-2"><span aria-hidden="true" className="size-2 rounded-sm bg-signal" />Recovered</span>
        {cases.length > 0 && (
          <span className="ml-auto font-mono tabular-nums">
            Total <span className="text-paper">{cases.length}</span>
            {currency ? ` · ${formatMoney(totalAmount, currency)}` : ` ${plural(cases.length, 'case')} (mixed currencies, amounts not added)`}
          </span>
        )}
      </div>
    </section>
  );
}

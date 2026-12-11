import React from 'react';
import { revenueByCurrency } from '@/lib/currency-metrics';
import { plural } from '@/lib/format';

// Fixed order and fixed colour per outcome group; every segment is also named
// in the legend with its count, so colour never carries meaning on its own.
// Keys and labels match the Recovery cases tabs (lib/format.js outcomeGroup).
const GROUPS = [
  { key: 'recovered', label: 'Recovered', bar: 'bg-signal' },
  { key: 'progress', label: 'In progress', bar: 'bg-paper/45' },
  { key: 'review', label: 'Needs review', bar: 'bg-hold' },
  // Blocked or failed cases on payments still open; a blocked case on a payment that was settled
  // anyway counts as recovered / closed (see the "Blocked cases" tile for every blocked case).
  { key: 'stopped', label: 'Blocked', bar: 'bg-stop', hint: 'Blocked or failed cases on payments that are still open' },
  { key: 'closed', label: 'Closed', bar: 'bg-muted/40' },
];

const num = (n) => (typeof n === 'number' ? n.toLocaleString('en-IN') : '—');

// Several currencies: one line per currency. The amount is one unbreakable unit (never split inside
// its digits, decimals or symbol); lines flow into as many columns as fit, so wrapping happens only
// between currencies. Each column is at least 15rem (or the full width when narrower), wide enough
// for the longest amount at this size.
function CurrencyAmounts({ rows, kind }) {
  return (
    <ul className="mt-5 grid grid-cols-[repeat(auto-fill,minmax(min(100%,15rem),1fr))] gap-x-8 gap-y-4">
      {rows.map((row) => {
        const zero = kind === 'atRisk' ? !row.atRiskAmount : !row.recoveredAmount;
        return (
          <li key={row.currency} className="flex min-w-0 items-baseline gap-3">
            <span className="w-9 shrink-0 font-mono text-[11px] tracking-[0.12em] text-muted">{row.currency}</span>
            <span className="min-w-0">
              <span
                className={`block whitespace-nowrap font-display text-2xl leading-none tracking-tight tabular-nums sm:text-3xl ${
                  zero ? 'text-muted' : 'text-paper'
                }`}
              >
                {kind === 'atRisk' ? row.atRiskShown : row.recoveredShown}
              </span>
              <span className="mt-1.5 block text-xs text-muted">{kind === 'atRisk' ? row.atRiskNote : row.recoveredNote}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

// Every figure here comes from GET /api/dashboard/summary: the merchant's complete dataset,
// aggregated by the backend. Money is counted once per payment, never once per case.
export default function OverviewMetrics({ summary = null, loading = false, error = null }) {
  const ready = Boolean(summary);
  // One row per currency from summary.revenue.byCurrency; amounts are never added across currencies.
  const money = revenueByCurrency(summary);
  const multiCurrency = money.length > 1;
  const primary = money[0] || null;
  const outcomes = summary?.outcomes || {};
  const total = summary?.cases?.total || 0;
  const pending = summary?.pendingReview || {};
  // Same definitions Ask RecoverIQ answers with (backend/db/queries/dashboard.queries.js).
  const blocked = summary?.blocked || null;
  const review = summary?.humanReview || null;

  const stats = [
    { label: 'Total cases', value: num(summary?.cases?.total), note: 'Every case the agents opened' },
    { label: 'Unique payments', value: num(summary?.cases?.uniquePayments), note: 'A payment can carry more than one case' },
    {
      label: 'Pending review cases',
      value: num(pending.cases),
      note: pending.cases ? 'Gated by the policy engine' : 'Queue is clear',
      tone: pending.cases ? 'text-hold' : '',
    },
    { label: 'Pending review payments', value: num(pending.payments), note: 'Payments with at least one case waiting' },
    {
      label: 'Recovery rate',
      value: ready ? `${summary.recoveryRate.payments}%` : '—',
      note: ready ? `${num(summary.payments.recovered)} of ${num(summary.payments.total)} ${plural(summary.payments.total, 'payment')} recovered` : '',
    },
    multiCurrency
      ? {
          // The at-risk money has its own full-width block above, per currency; this tile keeps the
          // grid complete with the open-payment count (a count, so safe to give across currencies).
          label: 'Open payments',
          value: num(summary.payments.open),
          note: `Still at risk in ${money.length} currencies, amounts above`,
        }
      : {
          label: 'Still at risk',
          value: primary ? primary.atRisk : '—',
          note: primary ? `${num(primary.atRiskPayments)} open ${plural(primary.atRiskPayments, 'payment')}` : '',
        },
    {
      label: 'Blocked cases',
      value: num(blocked?.cases),
      note: blocked
        ? `${num(blocked.payments)} ${plural(blocked.payments, 'payment')} · ${num(blocked.onRecoveredPayments + blocked.onClosedPayments)} later settled`
        : '',
    },
    {
      label: 'Human review rate',
      value: review ? `${review.cases.rate}%` : '—',
      note: review ? `${num(review.cases.routed)} of ${num(review.cases.total)} ${plural(review.cases.total, 'case')} · ${review.payments.rate}% of payments` : '',
    },
  ];

  return (
    <section aria-label="Recovery summary" className="overflow-hidden rounded-2xl border border-line bg-ink-raised">
      {error && !ready && (
        <p role="alert" className="border-b border-line bg-stop/10 px-6 py-2.5 text-xs text-stop sm:px-8">
          Totals could not be loaded: {error}
        </p>
      )}
      {multiCurrency && (
        // Several currencies: Recovered revenue and Still at risk each get the full row width
        // (side by side from xl), one line per currency, never a combined or converted headline.
        <div className="grid border-b border-line xl:grid-cols-2">
          <div className="relative border-b border-line p-6 sm:p-8 xl:border-b-0 xl:border-r">
            <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted">Recovered revenue · by currency</p>
            <CurrencyAmounts rows={money} kind="recovered" />
            <p className="mt-4 text-sm text-muted">
              <span className="text-paper">{num(summary.payments.recovered)}</span> failed {plural(summary.payments.recovered, 'payment')} turned back
              into captured revenue, each counted once; each currency is shown on its own and never added or converted.
            </p>
            <span aria-hidden="true" className="absolute bottom-0 left-6 h-px w-16 bg-signal sm:left-8" />
          </div>
          <div className="p-6 sm:p-8">
            <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted">Still at risk · by currency</p>
            <CurrencyAmounts rows={money} kind="atRisk" />
            <p className="mt-4 text-sm text-muted">
              <span className="text-paper">{num(summary.payments.open)}</span> open {plural(summary.payments.open, 'payment')}, not yet recovered or closed; amounts
              are not added across currencies.
            </p>
          </div>
        </div>
      )}

      <div className={multiCurrency ? 'grid' : 'grid lg:grid-cols-[minmax(0,1.1fr)_minmax(0,2fr)]'}>
        {!multiCurrency && (
          <div className="relative border-b border-line p-6 sm:p-8 lg:border-b-0 lg:border-r">
            <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted">Recovered revenue</p>
            <p className="mt-5 font-display text-5xl leading-none tracking-tight text-paper sm:text-6xl">
              {ready && primary ? primary.recovered : <span className="text-muted">—</span>}
            </p>
            <p className="mt-4 text-sm text-muted">
              <span className="text-paper">{num(ready ? summary.payments.recovered : undefined)}</span> failed{' '}
              {plural(ready ? summary.payments.recovered : undefined, 'payment')} turned back into captured revenue, each counted once.
            </p>
            <span aria-hidden="true" className="absolute bottom-0 left-6 h-px w-16 bg-signal sm:left-8" />
          </div>
        )}

        <dl className={`grid grid-cols-2 gap-px bg-line sm:grid-cols-4 ${multiCurrency ? '' : 'lg:grid-cols-2 xl:grid-cols-4'}`}>
          {stats.map((stat) => (
            <div key={stat.label} className="bg-ink-raised p-5 sm:p-6">
              <dt className="text-xs text-muted">{stat.label}</dt>
              <dd className={`mt-3 font-display text-3xl leading-none tracking-tight tabular-nums ${stat.tone || 'text-paper'}`}>
                {loading && !ready ? '—' : stat.value}
              </dd>
              <dd className="mt-2 text-xs leading-snug text-muted">{stat.note}</dd>
            </div>
          ))}
        </dl>
      </div>

      <div className="border-t border-line px-6 py-5 sm:px-8">
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="text-sm font-medium text-paper">Where every case stands</h2>
          <span className="font-mono text-[11px] text-muted">{num(summary?.cases?.total)} {plural(summary?.cases?.total, 'case')}</span>
        </div>

        <div
          className="mt-3 flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full bg-line"
          role="img"
          aria-label={GROUPS.map((g) => `${g.label}: ${outcomes[g.key] ?? 0}`).join(', ')}
        >
          {total > 0 &&
            GROUPS.filter((g) => outcomes[g.key] > 0).map((g) => (
              <span
                key={g.key}
                className={`h-full first:rounded-l-full last:rounded-r-full ${g.bar}`}
                style={{ width: `${(outcomes[g.key] / total) * 100}%` }}
                title={`${g.label}: ${outcomes[g.key]} (${Math.round((outcomes[g.key] / total) * 100)}%)`}
              />
            ))}
        </div>

        <ul className="mt-4 flex flex-wrap gap-x-6 gap-y-2">
          {GROUPS.map((g) => (
            <li key={g.key} className="flex items-center gap-2 text-xs text-muted" title={g.hint}>
              <span aria-hidden="true" className={`size-2 rounded-sm ${g.bar}`} />
              {g.label}
              <span className="font-mono tabular-nums text-paper">{num(outcomes[g.key])}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

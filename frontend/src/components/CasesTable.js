'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { OutcomeBadge, PolicyBadge, ScoreMeter } from './StatusBadge';
import { actionLabel, countByOutcome, countLabel, filterCases, formatMoney, outcomeGroup, plural, reasonLabel, relativeTime, shortId, toScore } from '@/lib/format';
import { describeQuery, pageRange, shouldScrollToResults } from '@/lib/case-query';

const VIEWS = [
  { key: 'all', label: 'All' },
  { key: 'review', label: 'Needs review' },
  { key: 'progress', label: 'In progress' },
  { key: 'recovered', label: 'Recovered' },
  { key: 'stopped', label: 'Blocked' },
  { key: 'closed', label: 'Closed' },
];

// Same classification as the Overview card and the backend summary (lib/format.js outcomeGroup).
const viewOf = (item) => outcomeGroup(item.decision, item.transaction);

// Search text waits this long after the last keystroke before it goes to the server.
const SEARCH_DEBOUNCE_MS = 300;
// Height of the sticky top bar below the lg breakpoint (dashboard layout, h-14) plus a little air.
const MOBILE_TOP_BAR_PX = 64;

const pagerButton =
  'inline-flex min-h-11 min-w-11 items-center justify-center rounded-full border border-line px-4 text-paper transition-colors hover:border-paper/60 focus-visible:border-signal focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40';

const inputBase =
  'rounded-full border border-line bg-ink px-3.5 py-2 text-xs text-paper placeholder:text-muted/70 transition-colors hover:border-muted/60 focus-visible:border-signal focus-visible:outline-none';

/**
 * Two modes:
 *  - client (default): filters and counts the `cases` it is given (the dashboard's latest cases);
 *  - server (`server` prop given): `cases` is one page of a server-side search over the complete
 *    dataset; search / policy / tab / page changes go to `server.onQueryChange` (the page keeps them
 *    in the URL). Rows, tab counts, range and page number all come from `server.display.result`
 *    and are described by that result's own query (lib/case-query.js describeResults), so they
 *    always agree even while a new query is loading.
 */
export default function CasesTable({
  cases = [],
  loading = false,
  error = null,
  onRetry = null,
  showFilters = true,
  title = 'Recovery cases',
  subtitle = null,
  limit = null,
  initialView = 'all',
  server = null,
}) {
  const router = useRouter();
  const pathname = usePathname();
  const serverMode = Boolean(server);
  const [localSearch, setLocalSearch] = useState('');
  const [localView, setLocalView] = useState(VIEWS.some((v) => v.key === initialView) ? initialView : 'all');
  const [localPolicy, setLocalPolicy] = useState('ALL');
  // Server mode: what is typed shows at once; the query follows after a short pause.
  const [searchDraft, setSearchDraft] = useState(server?.query?.search || '');
  // When the URL's search changes from outside the box (Back / Forward, a shared link), show it.
  const urlSearch = server?.query?.search || '';
  const [syncedSearch, setSyncedSearch] = useState(urlSearch);
  if (serverMode && urlSearch !== syncedSearch) {
    setSyncedSearch(urlSearch);
    if (urlSearch.trim() !== searchDraft.trim()) setSearchDraft(urlSearch);
  }
  const display = server?.display || null;
  const shown = display?.result || null;
  const sectionRef = useRef(null);
  const headingRef = useRef(null);

  const search = serverMode ? searchDraft : localSearch;
  const view = serverMode ? server.query.view : localView;
  const policy = serverMode ? server.query.policy : localPolicy;

  const onQueryChange = server?.onQueryChange;
  const serverSearch = server?.query?.search || '';
  useEffect(() => {
    if (!onQueryChange || searchDraft.trim() === serverSearch.trim()) return undefined;
    const timer = setTimeout(() => onQueryChange({ search: searchDraft, page: 0 }), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [onQueryChange, searchDraft, serverSearch]);

  // Client mode: search and the policy filter narrow the set first; tab counts are taken
  // from that narrowed set, so a tab's number always matches what it shows.
  const matching = useMemo(
    () => (serverMode ? cases : filterCases(cases, { search, policy: showFilters ? policy : 'ALL' })),
    [serverMode, cases, search, policy, showFilters]
  );

  const counts = useMemo(() => (serverMode ? shown?.counts || {} : countByOutcome(matching)), [serverMode, shown, matching]);

  const filtered = useMemo(
    () => (!serverMode && showFilters && view !== 'all' ? matching.filter((item) => viewOf(item) === view) : matching),
    [serverMode, matching, view, showFilters]
  );

  const rows = limit ? filtered.slice(0, limit) : filtered;
  // Server mode: the displayed result's query decides "no cases at all" vs "no match".
  const shownQuery = shown?.query;
  const nothingAtAll = serverMode
    ? Boolean(shownQuery) && !shownQuery.search.trim() && shownQuery.policy === 'ALL' && shownQuery.view === 'all' && shown.total === 0
    : cases.length === 0;

  // Keep ?view= in the address bar so a tab can be bookmarked or shared. The
  // native history API updates the URL instantly without a server round trip
  // (supported by Next.js; see "Linking and navigating" in the Next docs).
  // Server mode: the page records the change in the URL (and history).
  const selectView = (key) => {
    if (serverMode) {
      server.onQueryChange({ view: key });
      return;
    }
    setLocalView(key);
    window.history.replaceState(null, '', key === 'all' ? pathname : `${pathname}?view=${key}`);
  };

  const selectPolicy = (value) => {
    if (serverMode) server.onQueryChange({ policy: value });
    else setLocalPolicy(value);
  };

  const range = serverMode ? pageRange(shown, server.pageSize) : null;
  // A different page or query is loading: the rows on screen belong to the previous one.
  const previous = display?.previous || null;
  const goToPage = (target) => server.onQueryChange({ page: target });

  // After Older / Newer: move focus to the results heading, and scroll only if their top is out of
  // view, so keyboard and screen-reader users land on the new page without a surprise jump.
  const focusToken = server?.focusToken || 0;
  useEffect(() => {
    if (!focusToken || !sectionRef.current) return;
    const offset = window.matchMedia('(min-width: 1024px)').matches ? 0 : MOBILE_TOP_BAR_PX;
    if (shouldScrollToResults(sectionRef.current.getBoundingClientRect().top, offset)) {
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      sectionRef.current.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
    }
    headingRef.current?.focus({ preventScroll: true });
  }, [focusToken]);

  return (
    <section ref={sectionRef} className="scroll-mt-20 overflow-hidden rounded-2xl border border-line bg-ink-raised lg:scroll-mt-6">
      <div className="flex flex-col gap-4 px-6 pt-5 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h2 ref={headingRef} tabIndex={-1} className="font-display text-2xl tracking-tight text-paper focus:outline-none">{title}</h2>
          {subtitle && <p className="mt-1 text-xs text-muted">{subtitle}</p>}
        </div>
        {showFilters && (
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative">
              <span className="sr-only">Search cases</span>
              <svg className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
              <input
                type="search"
                value={search}
                onChange={(e) => (serverMode ? setSearchDraft(e.target.value) : setLocalSearch(e.target.value))}
                placeholder="Search customer, case or reason"
                className={`${inputBase} w-64 max-w-full pl-8`}
              />
            </label>
            <label>
              <span className="sr-only">Policy verdict</span>
              <select value={policy} onChange={(e) => selectPolicy(e.target.value)} className={`${inputBase} pr-8`}>
                <option value="ALL">Any policy verdict</option>
                <option value="ALLOW">Allowed</option>
                <option value="REQUIRE_APPROVAL">Needed approval</option>
                <option value="BLOCK">Blocked</option>
              </select>
            </label>
          </div>
        )}
      </div>

      {showFilters ? (
        <div
          role="tablist"
          aria-label="Filter by outcome"
          className="mt-4 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-line px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {VIEWS.map((v) => {
            const active = view === v.key;
            return (
              <button
                key={v.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => selectView(v.key)}
                className={`relative flex shrink-0 items-center gap-2 px-3 pb-3 pt-1 text-sm transition-colors ${
                  active ? 'text-paper' : 'text-muted hover:text-paper'
                }`}
              >
                {v.label}
                <span className={`rounded-full px-1.5 font-mono text-[11px] tabular-nums ${active ? 'bg-paper/10 text-paper' : 'text-muted'}`}>
                  {counts[v.key] ?? '—'}
                </span>
                {active && <span aria-hidden="true" className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-signal" />}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="mt-5 border-b border-line" />
      )}

      {serverMode && previous && (
        <p role="status" className="border-b border-line bg-hold/10 px-6 py-2.5 text-xs text-hold">
          {previous.kind === 'page'
            ? `Loading page ${(server.query.page + 1).toLocaleString('en-IN')}… Page ${(range.page + 1).toLocaleString('en-IN')} is shown until it arrives.`
            : `Showing earlier results for ${describeQuery(previous.query)} while results for ${describeQuery(server.query)} load.`}
        </p>
      )}

      {serverMode && display?.refreshError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-stop/10 px-6 py-2 text-xs text-stop">
          <span>Could not refresh these results: {display.refreshError} Showing the last successful load.</span>
          {onRetry && (
            <button type="button" onClick={onRetry} className="inline-flex min-h-11 items-center rounded-full px-3 font-medium text-paper hover:text-signal">
              Try again
            </button>
          )}
        </div>
      )}

      {loading && cases.length === 0 && (
        <div className="space-y-px" aria-busy="true">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="mx-6 my-3 h-10 animate-pulse rounded-lg bg-line/40" />
          ))}
        </div>
      )}

      {!loading && error && cases.length === 0 && (
        <div className="px-6 py-12 text-center">
          {/* Announced once when the failure appears (it mounts with its text); re-renders with the
              same text do not repeat it. The Try again button stays outside the announcement. */}
          <div role="alert" aria-atomic="true">
            <p className="text-sm font-medium text-stop">
              {serverMode ? `Could not load results for ${describeQuery(server.query)}.` : 'Unable to load recovery cases.'}
            </p>
            <p className="mt-1 text-xs text-muted">{error}</p>
          </div>
          {onRetry && (
            <button type="button" onClick={onRetry} className="mt-4 rounded-full border border-line px-4 py-1.5 text-xs text-paper hover:border-paper/60">
              Try again
            </button>
          )}
        </div>
      )}

      {!loading && !error && rows.length === 0 && (
        <div className="px-6 py-14 text-center">
          <p className="text-sm font-medium text-paper">{nothingAtAll ? 'No recovery cases yet' : 'No cases match these filters'}</p>
          <p className="mx-auto mt-1 max-w-sm text-xs text-muted">
            {nothingAtAll ? 'Simulate a failed payment to see the agents open a case.' : 'Try a different search or outcome.'}
          </p>
        </div>
      )}

      {/* Phone: one card per case, everything visible without sideways scrolling. */}
      {rows.length > 0 && (
        <ul className={`divide-y divide-line md:hidden ${previous ? 'opacity-60' : ''}`} aria-busy={previous ? true : undefined}>
          {rows.map((item) => {
            const dec = item.decision || {};
            const txn = item.transaction || {};
            const cust = item.customer || {};
            return (
              <li key={dec.id || txn.id}>
                <Link href={`/dashboard/cases/${dec.id}`} className="block px-5 py-4 transition-colors hover:bg-paper/[0.03]">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0 truncate text-sm text-paper">{cust.name || 'Unknown customer'}</span>
                    <span className="shrink-0 font-mono text-[13px] tabular-nums text-paper">{formatMoney(txn.amount, txn.currency)}</span>
                  </div>
                  <p className="mt-1 truncate text-xs text-muted">
                    {reasonLabel(txn.failureReason)} · {actionLabel(dec.finalAction || dec.recommendedAction)}
                  </p>
                  <div className="mt-2.5 flex items-center justify-between gap-3">
                    <OutcomeBadge decision={dec} transaction={txn} />
                    <span className="shrink-0 text-[11px] text-muted">{relativeTime(dec.createdAt)}</span>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      )}

      {/* Tablet and up: a table. Lower-priority columns appear as width allows. */}
      {rows.length > 0 && (
        <div className={`hidden overflow-x-auto md:block ${previous ? 'opacity-60' : ''}`} aria-busy={previous ? true : undefined}>
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="text-[11px] uppercase tracking-[0.12em] text-muted">
                <th scope="col" className="py-3 pl-6 pr-3 font-medium">Customer</th>
                <th scope="col" className="px-3 py-3 text-right font-medium">Amount</th>
                <th scope="col" className="hidden px-3 py-3 font-medium xl:table-cell">Failure</th>
                <th scope="col" className="hidden px-3 py-3 font-medium min-[1320px]:table-cell">Likelihood</th>
                <th scope="col" className="px-3 py-3 font-medium">Action</th>
                {showFilters && <th scope="col" className="hidden px-3 py-3 font-medium 2xl:table-cell">Policy</th>}
                <th scope="col" className="px-3 py-3 font-medium">Outcome</th>
                <th scope="col" className="py-3 pl-3 pr-6 text-right font-medium">When</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line border-t border-line">
              {rows.map((item) => {
                const dec = item.decision || {};
                const txn = item.transaction || {};
                const cust = item.customer || {};
                const href = `/dashboard/cases/${dec.id}`;
                return (
                  <tr
                    key={dec.id || txn.id}
                    onClick={(e) => {
                      if (e.target.closest('a')) return;
                      router.push(href);
                    }}
                    className="group cursor-pointer transition-colors hover:bg-paper/[0.03]"
                  >
                    <td className="py-3.5 pl-6 pr-3">
                      <Link href={href} className="block max-w-[11rem] truncate text-paper group-hover:text-signal focus-visible:text-signal focus-visible:outline-none xl:max-w-[14rem]">
                        {cust.name || 'Unknown customer'}
                      </Link>
                      <span className="block truncate text-[11px] text-muted">
                        {/* Below xl the Failure column is hidden, so the reason rides here. */}
                        <span className="xl:hidden">{reasonLabel(txn.failureReason)} · </span>
                        <span className="font-mono">{shortId(dec.id)}</span>
                      </span>
                    </td>
                    <td className="px-3 py-3.5 text-right font-mono text-[13px] tabular-nums text-paper">
                      {formatMoney(txn.amount, txn.currency)}
                    </td>
                    <td className="hidden whitespace-nowrap px-3 py-3.5 text-paper/85 xl:table-cell">{reasonLabel(txn.failureReason)}</td>
                    <td className="hidden px-3 py-3.5 min-[1320px]:table-cell">
                      <ScoreMeter score={toScore(dec.mlScore)} />
                    </td>
                    <td className="whitespace-nowrap px-3 py-3.5 text-paper/85">{actionLabel(dec.finalAction || dec.recommendedAction)}</td>
                    {showFilters && (
                      <td className="hidden px-3 py-3.5 2xl:table-cell">
                        <PolicyBadge decision={dec.guardrailResult} />
                      </td>
                    )}
                    <td className="px-3 py-3.5">
                      <OutcomeBadge decision={dec} transaction={txn} />
                    </td>
                    <td className="whitespace-nowrap py-3.5 pl-3 pr-6 text-right text-xs text-muted" title={dec.createdAt ? new Date(dec.createdAt).toLocaleString('en-IN') : undefined}>
                      {relativeTime(dec.createdAt)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {rows.length > 0 && !serverMode && (
        <div className="flex items-center justify-between border-t border-line px-6 py-3 text-xs text-muted">
          <span>
            Showing <span className="text-paper">{rows.length}</span> of {filtered.length}
          </span>
          {limit && filtered.length > limit && (
            <Link href="/dashboard/cases" className="font-medium text-signal hover:text-paper">
              View all cases →
            </Link>
          )}
        </div>
      )}

      {rows.length > 0 && serverMode && (
        <nav aria-label="Pages" className="flex flex-col gap-2 border-t border-line px-6 py-2 text-xs text-muted sm:flex-row sm:items-center sm:justify-between">
          {/* Every figure here comes from the displayed result, never from the query being loaded. */}
          <span aria-live="polite">
            Showing <span className="text-paper tabular-nums">{range.from.toLocaleString('en-IN')}–{range.to.toLocaleString('en-IN')}</span> of{' '}
            <span className="text-paper tabular-nums">{range.total.toLocaleString('en-IN')}</span> {plural(range.total, 'case')}
            {typeof shown.uniquePayments === 'number' && ` on ${countLabel(shown.uniquePayments, 'payment')}`}
          </span>
          <span className="flex items-center justify-between gap-2 sm:justify-end">
            <button type="button" onClick={() => goToPage(range.page - 1)} disabled={range.page === 0 || Boolean(previous)} className={pagerButton}>
              ← Newer
            </button>
            <span className="tabular-nums">
              Page {(range.page + 1).toLocaleString('en-IN')} of {range.pageCount.toLocaleString('en-IN')}
            </span>
            <button type="button" onClick={() => goToPage(range.page + 1)} disabled={range.page + 1 >= range.pageCount || Boolean(previous)} className={pagerButton}>
              Older →
            </button>
          </span>
        </nav>
      )}
    </section>
  );
}

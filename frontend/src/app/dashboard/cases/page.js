'use client';

import React, { Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import Header from '@/components/Header';
import CasesTable from '@/components/CasesTable';
import { fetchDashboardSummary, searchCases } from '@/lib/api';
import {
  applyCaseQueryChange,
  caseQueryToSearch,
  commitCaseQuery,
  describeResults,
  errorText,
  initialResultsState,
  parseCaseQuery,
  resultsReducer,
  sameResultSet,
} from '@/lib/case-query';
import { countLabel } from '@/lib/format';

const PAGE_SIZE = 25;
const REFRESH_MS = 10000;

const num = (n) => n.toLocaleString('en-IN');

const HEADER = {
  eyebrow: 'Recovery cases',
  title: 'Every failed payment, and what happened next',
  subtitle: 'Search by customer or case, filter by outcome, and open any case for its full decision trail.',
};

// useSearchParams() sits under a Suspense boundary (Next docs: useSearchParams > Prerendering), so
// the shell is prerendered and the URL-driven part renders in the browser.
export default function RecoveryCasesPage() {
  return (
    <Suspense
      fallback={
        <div className="space-y-6 pb-12">
          <Header {...HEADER} />
          <div className="h-64 animate-pulse rounded-2xl border border-line bg-ink-raised" aria-busy="true" />
        </div>
      }
    >
      <RecoveryCasesExplorer />
    </Suspense>
  );
}

// Search, filters, tab counts and pages run on the server over the merchant's complete case
// history (GET /api/decisions/search); only the current page is in the browser. The URL holds the
// query (q, policy, view, page), so reload, shared links and Back / Forward restore it.
function RecoveryCasesExplorer() {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const query = useMemo(() => parseCaseQuery(searchParams), [searchParams]);

  const [state, dispatch] = useReducer(resultsReducer, initialResultsState);
  const [summary, setSummary] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [focusToken, setFocusToken] = useState(0);

  // The result set's snapshot (from its first load): later pages reuse it so they neither gain nor
  // lose rows while new cases arrive. Never stored in the URL: a restored URL starts a fresh one.
  const asOfRef = useRef(null);
  const requestRef = useRef(0);
  const lastQueryRef = useRef(null);
  const lastChangeWasSearchRef = useRef(false);
  const focusPageRef = useRef(null); // page whose arrival should move focus to the results

  const load = useCallback(async (q, { live = false, manual = false } = {}) => {
    const id = ++requestRef.current;
    dispatch({ type: 'request', id, query: q });
    if (manual) setRefreshing(true);
    try {
      const [res, sumRes] = await Promise.all([
        searchCases({
          q: q.search,
          policy: q.policy,
          view: q.view,
          limit: PAGE_SIZE,
          offset: q.page * PAGE_SIZE,
          asOf: live ? null : asOfRef.current,
        }),
        fetchDashboardSummary().catch(() => null),
      ]);
      if (id !== requestRef.current) return; // a newer request has replaced this one
      asOfRef.current = res.asOf;
      dispatch({ type: 'success', id, query: q, payload: res });
      if (sumRes?.success) setSummary(sumRes.data);
      if (focusPageRef.current === q.page) {
        focusPageRef.current = null;
        setFocusToken((n) => n + 1);
      }
      // The set shrank below this page (e.g. cases moved tab): show its last page instead.
      if (res.count === 0 && q.page > 0 && res.total > 0) {
        const last = applyCaseQueryChange(q, { page: Math.ceil(res.total / PAGE_SIZE) - 1 });
        window.history.replaceState(null, '', `${window.location.pathname}${caseQueryToSearch(last)}`);
      }
    } catch (err) {
      if (id !== requestRef.current) return;
      console.error('Error loading recovery cases:', err);
      dispatch({ type: 'failure', id, query: q, message: errorText(err, 'The cases could not be loaded.') });
    } finally {
      if (manual) setRefreshing(false);
    }
  }, []);

  // Load whenever the URL query changes. A changed search / policy / tab is a new result set
  // (fresh snapshot); a page change keeps the current one. Scheduled, not called inline, so state
  // updates happen from a callback.
  useEffect(() => {
    const prev = lastQueryRef.current;
    const newSet = !prev || !sameResultSet(prev, query);
    lastQueryRef.current = query;
    const timer = setTimeout(() => load(query, { live: newSet }), 0);
    return () => clearTimeout(timer);
  }, [query, load]);

  // Auto refresh: the first page follows new cases live; later pages keep their snapshot so the
  // rows under the reader do not shift (their statuses still update).
  useEffect(() => {
    const interval = setInterval(() => {
      const q = lastQueryRef.current;
      if (q) load(q, { live: q.page === 0 });
    }, REFRESH_MS);
    return () => clearInterval(interval);
  }, [load]);

  // Back / Forward: the next search edit starts a new history entry again.
  useEffect(() => {
    const onPop = () => { lastChangeWasSearchRef.current = false; };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const onQueryChange = useCallback((patch) => {
    const current = parseCaseQuery(window.location.search);
    const next = applyCaseQueryChange(current, patch);
    if ('page' in patch && Object.keys(patch).length === 1) focusPageRef.current = next.page;
    // pushState / replaceState are integrated with the Next router: useSearchParams() updates.
    lastChangeWasSearchRef.current = commitCaseQuery(window, pathname, current, next, {
      lastChangeWasSearch: lastChangeWasSearchRef.current,
    });
  }, [pathname]);

  const retry = useCallback(() => {
    if (lastQueryRef.current) load(lastQueryRef.current, { live: true, manual: true });
  }, [load]);

  const display = useMemo(() => describeResults(state, query), [state, query]);
  const server = useMemo(
    () => ({ query, display, pageSize: PAGE_SIZE, onQueryChange, onRetry: retry, focusToken }),
    [query, display, onQueryChange, retry, focusToken]
  );

  const stale = summary?.pendingReview?.staleCasesOnSettledPayments || 0;

  return (
    <div className="space-y-6 pb-12">
      <Header {...HEADER} onRefresh={retry} refreshing={refreshing} />

      <CasesTable
        cases={display.result?.data || []}
        loading={display.mode === 'loading'}
        error={display.mode === 'error' ? display.message : null}
        onRetry={retry}
        showFilters
        server={server}
        title="All cases"
        subtitle={
          summary
            ? `Search, filters and tab counts cover all ${countLabel(summary.cases.total, 'case')} on ${countLabel(summary.cases.uniquePayments, 'unique payment')}; ` +
              `${countLabel(summary.pendingReview.cases, 'case')} ${summary.pendingReview.cases === 1 ? 'awaits' : 'await'} review on ${countLabel(summary.pendingReview.payments, 'payment')}` +
              (stale ? ` (${num(stale)} older pending ${stale === 1 ? 'case is' : 'cases are'} on payments already settled and no longer need review)` : '') +
              '. Refreshed every 10 seconds.'
            : 'Search, filters and tab counts cover every case. Refreshed every 10 seconds.'
        }
      />
    </div>
  );
}

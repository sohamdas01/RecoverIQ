import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_CASE_QUERY,
  applyCaseQueryChange,
  caseQueryToSearch,
  commitCaseQuery,
  describeQuery,
  describeResults,
  errorText,
  httpErrorMessage,
  initialResultsState,
  pageRange,
  parseCaseQuery,
  resultsReducer,
  shouldScrollToResults,
} from './case-query.js';

const PAGE = 25;
const q = (over = {}) => ({ ...DEFAULT_CASE_QUERY, ...over });
const rows = (n, prefix = 'c') => Array.from({ length: n }, (_, i) => ({ decision: { id: `${prefix}${i}` } }));
const payload = (n, total, extra = {}) => ({ data: rows(n), total, counts: { all: total }, uniquePayments: total, asOf: '2026-11-28T10:00:00.000Z', ...extra });

// Runs request -> success/failure through the reducer, as the page does.
function run(state, id, query, outcome) {
  let s = resultsReducer(state, { type: 'request', id, query });
  if (outcome?.payload) s = resultsReducer(s, { type: 'success', id, query, payload: outcome.payload });
  if (outcome?.message) s = resultsReducer(s, { type: 'failure', id, query, message: outcome.message });
  return s;
}

/** A browser history double: entries, an index, push / replace / back / forward. */
function fakeBrowser(start) {
  const entries = [start];
  let index = 0;
  return {
    history: {
      pushState(_s, _t, url) { entries.splice(index + 1); entries.push(url); index += 1; },
      replaceState(_s, _t, url) { entries[index] = url; },
    },
    back() { index = Math.max(0, index - 1); },
    forward() { index = Math.min(entries.length - 1, index + 1); },
    get url() { return entries[index]; },
    get length() { return entries.length; },
    query() { return parseCaseQuery(new URL(entries[index], 'http://x').search); },
  };
}

// ---- URL state ----------------------------------------------------------------------------------

test('URL state: a shared / reloaded URL restores search, policy, view and page', () => {
  assert.deepEqual(parseCaseQuery('?q=priya&policy=BLOCK&view=review&page=4'), { search: 'priya', policy: 'BLOCK', view: 'review', page: 3 });
  // Existing ?view=review links keep working.
  assert.deepEqual(parseCaseQuery('?view=review'), q({ view: 'review' }));
  // Garbage falls back to the defaults instead of breaking the page.
  assert.deepEqual(parseCaseQuery('?policy=DROP&view=everything&page=-2'), DEFAULT_CASE_QUERY);
  assert.deepEqual(parseCaseQuery('?page=abc'), DEFAULT_CASE_QUERY);
  assert.equal(parseCaseQuery(`?q=${'x'.repeat(500)}`).search.length, 200);
  // Next's ReadonlyURLSearchParams has the same get() shape.
  assert.deepEqual(parseCaseQuery(new URLSearchParams('view=closed&page=2')), q({ view: 'closed', page: 1 }));
});

test('URL state: defaults are left out, the round trip is exact, and asOf is never stored', () => {
  assert.equal(caseQueryToSearch(DEFAULT_CASE_QUERY), '');
  assert.equal(caseQueryToSearch(q({ view: 'review' })), '?view=review');
  const full = { search: 'rohan das', policy: 'REQUIRE_APPROVAL', view: 'progress', page: 2 };
  assert.equal(caseQueryToSearch(full), '?q=rohan+das&policy=REQUIRE_APPROVAL&view=progress&page=3');
  assert.deepEqual(parseCaseQuery(caseQueryToSearch(full)), full);
  assert.ok(!caseQueryToSearch({ ...full, asOf: '2026-01-01T00:00:00Z' }).includes('asOf'), 'a restored URL starts a fresh snapshot');
});

test('changing search, policy or view resets to the first page; changing the page does not', () => {
  const onPage4 = q({ search: 'priya', page: 3 });
  assert.equal(applyCaseQueryChange(onPage4, { search: 'rohan' }).page, 0);
  assert.equal(applyCaseQueryChange(onPage4, { policy: 'BLOCK' }).page, 0);
  assert.equal(applyCaseQueryChange(onPage4, { view: 'review' }).page, 0);
  assert.equal(applyCaseQueryChange(onPage4, { page: 4 }).page, 4);
  assert.equal(applyCaseQueryChange(onPage4, { search: 'priya ' }).page, 3, 'trailing space is the same search');
});

test('history: typing adds one entry, filters and pages add one each, Back / Forward restore them', () => {
  const b = fakeBrowser('/dashboard/cases?view=review');
  let cur = b.query();
  let lastSearch = false;
  const change = (patch) => {
    const next = applyCaseQueryChange(cur, patch);
    lastSearch = commitCaseQuery(b, '/dashboard/cases', cur, next, { lastChangeWasSearch: lastSearch });
    cur = b.query();
  };

  for (const text of ['p', 'pri', 'priya']) change({ search: text }); // three debounced commits
  assert.equal(b.length, 2, 'one entry for the whole search edit');
  assert.equal(b.url, '/dashboard/cases?q=priya&view=review');

  change({ policy: 'BLOCK' });
  change({ page: 1 });
  change({ page: 1 }); // no change, no entry
  assert.equal(b.length, 4);
  assert.deepEqual(cur, { search: 'priya', policy: 'BLOCK', view: 'review', page: 1 });

  b.back();
  assert.deepEqual(b.query(), { search: 'priya', policy: 'BLOCK', view: 'review', page: 0 });
  b.back();
  assert.deepEqual(b.query(), q({ search: 'priya', view: 'review' }));
  b.back();
  assert.deepEqual(b.query(), q({ view: 'review' }), 'back to the original ?view=review');
  b.forward();
  b.forward();
  assert.deepEqual(b.query(), { search: 'priya', policy: 'BLOCK', view: 'review', page: 0 });

  // After Back (popstate resets the flag) a new search edit is a new entry again.
  cur = b.query();
  lastSearch = false;
  change({ search: 'rohan' });
  assert.equal(b.url, '/dashboard/cases?q=rohan&policy=BLOCK&view=review');
  b.back();
  assert.deepEqual(b.query(), { search: 'priya', policy: 'BLOCK', view: 'review', page: 0 });
});

// ---- Loading-state consistency ---------------------------------------------------------------

test('loading: while a new search loads from page 4, rows, range and page number all describe the old result', () => {
  const page4 = q({ search: 'priya', page: 3 });
  let s = run(initialResultsState, 1, page4, { payload: payload(2, 77) });

  const typed = applyCaseQueryChange(page4, { search: 'rohan' }); // page reset to 0 in the URL
  s = resultsReducer(s, { type: 'request', id: 2, query: typed });
  const view = describeResults(s, typed);
  assert.equal(view.mode, 'rows');
  assert.deepEqual(view.previous, { kind: 'query', query: page4 }, 'explicitly marked as earlier results');
  const range = pageRange(view.result, PAGE);
  assert.deepEqual(range, { page: 3, pageCount: 4, from: 76, to: 77, total: 77 }, 'never "1–2 of 77 · Page 1 of 4"');
  assert.match(describeQuery(view.previous.query), /“priya”/);

  // Older within the same set: marked as a page load.
  const next = applyCaseQueryChange(q({ search: 'priya', page: 0 }), { page: 1 });
  let t = run(initialResultsState, 1, q({ search: 'priya' }), { payload: payload(25, 77) });
  t = resultsReducer(t, { type: 'request', id: 2, query: next });
  assert.equal(describeResults(t, next).previous.kind, 'page');
  assert.equal(pageRange(describeResults(t, next).result, PAGE).page, 0);

  // Once the new result arrives, everything describes it.
  s = resultsReducer(s, { type: 'success', id: 2, query: typed, payload: payload(3, 3) });
  const done = describeResults(s, typed);
  assert.equal(done.previous, null);
  assert.deepEqual(pageRange(done.result, PAGE), { page: 0, pageCount: 1, from: 1, to: 3, total: 3 });
});

test('loading: nothing yet -> loading; an answer to an older request is ignored', () => {
  assert.equal(describeResults(initialResultsState, DEFAULT_CASE_QUERY).mode, 'loading');
  let s = resultsReducer(initialResultsState, { type: 'request', id: 1, query: q({ search: 'priya' }) });
  s = resultsReducer(s, { type: 'request', id: 2, query: q({ search: 'rohan' }) });
  const late = resultsReducer(s, { type: 'success', id: 1, query: q({ search: 'priya' }), payload: payload(5, 5) });
  assert.equal(late, s, 'the slower, older answer never replaces the newer request');
  assert.equal(describeResults(late, q({ search: 'rohan' })).mode, 'loading');
});

// ---- Search failure / stale results --------------------------------------------------------------

test('failure: a failed new search clears the previous query\'s rows and offers retry', () => {
  let s = run(initialResultsState, 1, q({ search: 'priya' }), { payload: payload(4, 4) });
  const rohan = q({ search: 'rohan' });
  s = run(s, 2, rohan, { message: 'Case search failed (HTTP 502).' });
  const view = describeResults(s, rohan);
  assert.equal(view.mode, 'error');
  assert.equal(view.result, null, 'priya results are not shown under the rohan search');
  assert.equal(view.message, 'Case search failed (HTTP 502).');
  assert.match(describeQuery(rohan), /rohan/);

  // Retry succeeds.
  s = run(s, 3, rohan, { payload: payload(1, 1) });
  assert.equal(describeResults(s, rohan).mode, 'rows');
  assert.equal(describeResults(s, rohan).result.query.search, 'rohan');
});

test('failure: a failed refresh of the same query keeps its rows with a clear notice', () => {
  const priya = q({ search: 'priya' });
  let s = run(initialResultsState, 1, priya, { payload: payload(4, 4) });
  s = run(s, 2, priya, { message: 'Could not reach the server. Check your connection and try again.' });
  const view = describeResults(s, priya);
  assert.equal(view.mode, 'rows');
  assert.equal(view.previous, null, 'these rows do match the current query');
  assert.match(view.refreshError, /reach the server/);
});

test('error text never ends with an empty detail', () => {
  assert.equal(httpErrorMessage(502, '', {}, 'Case search'), 'Case search failed (HTTP 502).');
  assert.equal(httpErrorMessage(500, 'Internal Server Error', null, 'Case search'), 'Case search failed (HTTP 500 Internal Server Error).');
  assert.equal(httpErrorMessage(400, '', { message: '  view must be one of …  ' }), 'view must be one of …');
  assert.equal(errorText(new Error('Failed to search cases:')), 'Failed to search cases');
  assert.equal(errorText(new Error('   ')), 'Something went wrong. Please try again.');
  assert.equal(errorText(null, 'The cases could not be loaded.'), 'The cases could not be loaded.');
  assert.equal(errorText(new TypeError('Failed to fetch')), 'Could not reach the server. Check your connection and try again.');
  for (const m of [errorText(new Error('x:')), httpErrorMessage(503, ' ', {})]) assert.ok(!/:\s*$/.test(m), m);
});

test('api.js searchCases reports an HTTP failure without a trailing empty detail', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html>bad gateway</html>', { status: 502, statusText: '' });
  try {
    const { searchCases } = await import('./api.js');
    await assert.rejects(() => searchCases({ q: 'rohan' }), (err) => {
      assert.equal(err.message, 'Case search failed (HTTP 502).');
      return true;
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---- Pagination focus / scroll and mobile targets ----------------------------------------------------

test('pagination: scroll only when the results top is out of view (or under the sticky bar)', () => {
  assert.equal(shouldScrollToResults(-480), true, 'clicked Older at the bottom of a long page');
  assert.equal(shouldScrollToResults(120), false, 'top already visible: no jump');
  assert.equal(shouldScrollToResults(30, 64), true, 'hidden under the 56px mobile top bar');
  assert.equal(shouldScrollToResults(Number.NaN), false);
});

test('pagination markup: 44px touch targets, keyboard-focusable heading, stacked layout on phones', () => {
  // No DOM renderer in this test setup: these are static checks on the component source.
  const src = readFileSync(new URL('../components/CasesTable.js', import.meta.url), 'utf8');
  const pager = src.match(/const pagerButton =\s*'([^']+)'/);
  assert.ok(pager, 'one shared class for both pager buttons');
  assert.match(pager[1], /\bmin-h-11\b/, 'min height 44px');
  assert.match(pager[1], /\bmin-w-11\b/, 'min width 44px');
  assert.match(pager[1], /focus-visible:/, 'visible keyboard focus');
  assert.equal((src.match(/className=\{pagerButton\}/g) || []).length, 2);
  assert.match(src, /<nav aria-label="Pages" className="flex flex-col[^"]*sm:flex-row/, 'stacks on narrow screens (375px)');
  assert.match(src, /<h2 ref=\{headingRef\} tabIndex=\{-1\}/, 'focus target after Older / Newer');
  assert.match(src, /focus\(\{ preventScroll: true \}\)/, 'focus never scrolls on its own');
  assert.match(src, /aria-live="polite"/, 'the new range is announced');
});

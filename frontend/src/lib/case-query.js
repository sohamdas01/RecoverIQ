/**
 * State rules for the Recovery Cases page (server-side search over the complete dataset).
 * Framework-free so it can be unit tested in Node; the page and CasesTable only wire it to React.
 *
 *  - The URL is the source of truth for the query: ?q=&policy=&view=&page= (page is 1-based in the
 *    URL, 0-based here; defaults are left out, so ?view=review keeps working). asOf snapshots are
 *    never put in the URL: a restored or shared URL always starts a fresh snapshot.
 *  - What is displayed (rows, tab counts, range, page number) always comes from ONE result and is
 *    described by that result's own query, never by the query being typed or loaded.
 *  - Results of a previous query are only shown while the new one loads, and then with an explicit
 *    indicator; if the new query fails they are cleared and an error with retry is shown.
 */

export const CASE_VIEWS = Object.freeze(['all', 'review', 'progress', 'recovered', 'stopped', 'closed']);
export const CASE_POLICIES = Object.freeze(['ALL', 'ALLOW', 'REQUIRE_APPROVAL', 'BLOCK']);
export const DEFAULT_CASE_QUERY = Object.freeze({ search: '', policy: 'ALL', view: 'all', page: 0 });

const MAX_SEARCH_LENGTH = 200; // same limit as the API
const MAX_PAGE = 10000;

const asParams = (input) => {
  if (input instanceof URLSearchParams) return input;
  if (input && typeof input.get === 'function') return input; // Next's ReadonlyURLSearchParams
  return new URLSearchParams(typeof input === 'string' ? input : '');
};

/** URL search params -> query. Unknown or invalid values fall back to the defaults. */
export function parseCaseQuery(input) {
  const params = asParams(input);
  const search = (params.get('q') || '').slice(0, MAX_SEARCH_LENGTH);
  const policy = params.get('policy');
  const view = params.get('view');
  const pageNumber = Number.parseInt(params.get('page') || '', 10);
  return {
    search,
    policy: CASE_POLICIES.includes(policy) ? policy : 'ALL',
    view: CASE_VIEWS.includes(view) ? view : 'all',
    page: Number.isFinite(pageNumber) && pageNumber >= 1 ? Math.min(pageNumber, MAX_PAGE) - 1 : 0,
  };
}

/** Query -> "?q=…&page=2" (or '' for the defaults). */
export function caseQueryToSearch(query) {
  const params = new URLSearchParams();
  const search = (query.search || '').trim();
  if (search) params.set('q', search);
  if (query.policy && query.policy !== 'ALL') params.set('policy', query.policy);
  if (query.view && query.view !== 'all') params.set('view', query.view);
  if (query.page > 0) params.set('page', String(query.page + 1));
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** Same search + policy + view: the same result set (pages of it may differ). */
export function sameResultSet(a, b) {
  return Boolean(a && b) && (a.search || '').trim() === (b.search || '').trim() && a.policy === b.policy && a.view === b.view;
}

export function sameCaseQuery(a, b) {
  return sameResultSet(a, b) && a.page === b.page;
}

/** Applies a change; any change other than the page starts again from the first page. */
export function applyCaseQueryChange(current, patch) {
  const next = { ...current, ...patch };
  if (!sameResultSet(current, next)) next.page = 0;
  return next;
}

/**
 * How to record a query change in the browser history:
 *  - null      nothing changed
 *  - 'replace' a search edit right after another search edit (typing does not add an entry per
 *              keystroke; the whole edit is one entry)
 *  - 'push'    anything else (policy, tab, page, the first search edit), so Back returns to it
 */
export function historyMethodFor(current, next, { lastChangeWasSearch = false } = {}) {
  if (sameCaseQuery(current, next)) return null;
  const searchOnly = (current.search || '').trim() !== (next.search || '').trim()
    && current.policy === next.policy && current.view === next.view;
  return searchOnly && lastChangeWasSearch ? 'replace' : 'push';
}

/**
 * Records `next` in `win.history` (window or a test double) and returns whether this change was a
 * search edit, for the next call's `lastChangeWasSearch`.
 */
export function commitCaseQuery(win, pathname, current, next, { lastChangeWasSearch = false } = {}) {
  const method = historyMethodFor(current, next, { lastChangeWasSearch });
  if (!method) return lastChangeWasSearch;
  const url = `${pathname}${caseQueryToSearch(next)}`;
  if (method === 'replace') win.history.replaceState(null, '', url);
  else win.history.pushState(null, '', url);
  return (current.search || '').trim() !== (next.search || '').trim();
}

// ---- Loaded results ---------------------------------------------------------------------------

export const initialResultsState = Object.freeze({ result: null, pending: null, error: null });

/**
 * request  { id, query }            a load started (a newer request replaces an older one)
 * success  { id, query, payload }   only the latest request's answer is kept
 * failure  { id, query, message }
 */
export function resultsReducer(state, action) {
  switch (action.type) {
    case 'request':
      return { ...state, pending: { id: action.id, query: action.query } };
    case 'success':
      if (state.pending?.id !== action.id) return state;
      return {
        result: {
          query: action.query,
          data: action.payload.data || [],
          counts: action.payload.counts || {},
          total: action.payload.total ?? 0,
          uniquePayments: action.payload.uniquePayments ?? null,
          asOf: action.payload.asOf || null,
        },
        pending: null,
        error: null,
      };
    case 'failure':
      if (state.pending?.id !== action.id) return state;
      return { ...state, pending: null, error: { query: action.query, message: action.message } };
    default:
      return state;
  }
}

/**
 * What the table shows for the current (URL) query.
 *  mode 'loading'  nothing to show yet
 *  mode 'error'    the current query failed and no result for it exists: stale rows are cleared
 *  mode 'rows' / 'empty'  `result` is displayed. When it belongs to another query, `previous` says
 *                  so ({ kind: 'page' | 'query', query }) and the UI labels it; `refreshing` /
 *                  `refreshError` concern a result that does match the current query.
 */
export function describeResults(state, query) {
  const { result, pending, error } = state;
  const errorForCurrent = Boolean(error && !pending && sameCaseQuery(error.query, query));

  if (result && sameCaseQuery(result.query, query)) {
    return {
      mode: result.data.length ? 'rows' : 'empty',
      result,
      previous: null,
      refreshing: Boolean(pending),
      refreshError: errorForCurrent ? error.message : null,
    };
  }
  if (errorForCurrent) return { mode: 'error', result: null, previous: null, message: error.message };
  if (result && result.data.length) {
    return {
      mode: 'rows',
      result,
      previous: { kind: sameResultSet(result.query, query) ? 'page' : 'query', query: result.query },
      refreshing: true,
      refreshError: null,
    };
  }
  return { mode: 'loading', result: null, previous: null };
}

/** The range line and page number for a displayed result, from that result's own query. */
export function pageRange(result, pageSize) {
  const total = result?.total ?? 0;
  const page = result?.query?.page ?? 0;
  const shown = result?.data?.length ?? 0;
  const from = shown ? page * pageSize + 1 : 0;
  return {
    page,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
    from,
    to: shown ? from + shown - 1 : 0,
    total,
  };
}

/** A short description of a query, for "previous results for …" and error lines. */
export function describeQuery(query) {
  const parts = [];
  if ((query.search || '').trim()) parts.push(`“${query.search.trim()}”`);
  if (query.policy && query.policy !== 'ALL') parts.push(`policy ${query.policy}`);
  if (query.view && query.view !== 'all') parts.push(`the ${query.view} tab`);
  return parts.length ? parts.join(', ') : 'all cases';
}

// ---- Errors -----------------------------------------------------------------------------------

/** "Search failed (HTTP 502 Bad Gateway)." when the server sent no message; never ends in ":". */
export function httpErrorMessage(status, statusText, body, what = 'Request') {
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (message) return message;
  const text = (statusText || '').trim();
  return `${what} failed (HTTP ${status}${text ? ` ${text}` : ''}).`;
}

/** A readable, never-empty message for any thrown value. */
export function errorText(err, fallback = 'Something went wrong. Please try again.') {
  if (err?.name === 'TypeError' && /fetch|network/i.test(err.message || '')) {
    return 'Could not reach the server. Check your connection and try again.';
  }
  const raw = typeof err === 'string' ? err : err?.message;
  const text = String(raw || '').trim().replace(/[\s:]+$/, '');
  return text || fallback;
}

// ---- Pagination focus / scroll ------------------------------------------------------------------

/**
 * After Older / Newer loads a page, focus moves to the results heading; the page scrolls only if
 * the top of the results is above the viewport (or under a sticky header of `offset` px), so a
 * reader who can already see the top is not moved.
 */
export function shouldScrollToResults(sectionTop, offset = 0) {
  return Number.isFinite(sectionTop) && sectionTop < offset;
}

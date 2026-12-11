// Dashboard headline money per currency (lib/currency-metrics.js, formatAmount /
// formatAmountBesideCode) and its wiring in OverviewMetrics. The amounts themselves come from the
// backend summary; the DB-backed money rules and the Ask RecoverIQ comparison are in
// backend/tests/multi-currency-dashboard.test.js. No DOM renderer here: layout classes are checked
// from source (the rendered layout was measured in a browser separately).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { revenueByCurrency } from './currency-metrics.js';
import { formatAmount, formatAmountBesideCode } from './format.js';

const overviewSrc = readFileSync(new URL('../components/dashboard/OverviewMetrics.js', import.meta.url), 'utf8');

const row = (currency, recoveredAmount, recoveredPayments, openAmount, openPayments, extra = {}) => ({
  currency, payments: recoveredPayments + openPayments, recoveredPayments, recoveredAmount, openPayments, openAmount, closedPayments: 0, closedAmount: 0, ...extra,
});
const summaryWith = (byCurrency) => ({
  revenue: {
    currency: byCurrency[0]?.currency || 'INR',
    recovered: byCurrency[0]?.recoveredAmount || 0,
    recoveredPayments: byCurrency[0]?.recoveredPayments || 0,
    atRisk: byCurrency[0]?.openAmount || 0,
    atRiskPayments: byCurrency[0]?.openPayments || 0,
    multipleCurrencies: byCurrency.length > 1,
    byCurrency,
  },
});

// Large, realistic amounts (Indian grouping, decimals, currencies with and without a symbol).
const FOUR = [
  row('INR', 1234567890.5, 412, 342910.4, 37),
  row('USD', 2750431.07, 58, 98765.43, 9),
  row('AED', 33120.25, 6, 0, 0),
  row('SGD', 0, 0, 64980.99, 4),
];
const SEVEN = [...FOUR, row('EUR', 1234567.89, 21, 1.5, 1), row('GBP', 1234567890.55, 3, 12345.67, 2), row('CHF', 987654.32, 5, 0, 0)];

// --- formatting -----------------------------------------------------------------------------

test('INR keeps Indian digit grouping and exact decimals', () => {
  assert.equal(formatAmount(342910.4, 'INR'), '₹3,42,910.40');
  assert.equal(formatAmount(12345678901.25, 'INR'), '₹12,34,56,78,901.25');
  assert.equal(formatAmount(1234, 'INR'), '₹1,234');
  assert.equal(formatAmountBesideCode(1234567890.5, 'INR'), '₹1,23,45,67,890.50', 'symbol kept beside the code');
});

test('USD and EUR with decimals, international grouping', () => {
  assert.equal(formatAmount(2750431.07, 'USD'), '$2,750,431.07');
  assert.equal(formatAmount(0.25, 'USD'), '$0.25');
  assert.equal(formatAmount(1234567.89, 'EUR'), '€1,234,567.89');
  assert.equal(formatAmount('12.10', 'EUR'), '€12.10');
  assert.equal(formatAmountBesideCode(2750431.07, 'USD'), '$2,750,431.07');
  assert.equal(formatAmountBesideCode(1.5, 'EUR'), '€1.50');
});

test('AED and SGD: the code is shown once (beside the amount), grouping and decimals unchanged', () => {
  // formatAmount (and Ask RecoverIQ) print the code itself for currencies without a symbol ...
  assert.equal(formatAmount(33120.25, 'AED'), 'AED 33,120.25');
  // ... so the dashboard line, which already shows the code, shows only the number.
  assert.equal(formatAmountBesideCode(33120.25, 'AED'), '33,120.25');
  assert.equal(formatAmountBesideCode(64980.99, 'SGD'), '64,980.99');
  assert.equal(formatAmountBesideCode(1200, 'CHF'), '1,200');
  assert.equal(formatAmountBesideCode(0, 'AED'), '0');
  // Symbols that carry their own disambiguation stay as they are; no symbol is invented.
  assert.equal(formatAmountBesideCode(99.5, 'CAD'), 'CA$99.50');
  assert.equal(formatAmountBesideCode(10, 'XYZ1'), '10.00', 'unknown code: the number, code shown beside it');
  // Same digits either way: only the code is dropped.
  for (const [v, c] of [[33120.25, 'AED'], [64980.99, 'SGD'], [987654.32, 'CHF'], [5, 'SAR']]) {
    assert.equal(formatAmount(v, c).replace(c, '').trim(), formatAmountBesideCode(v, c));
  }
});

test('display amounts contain no break opportunities (they render as one unit)', () => {
  for (const r of revenueByCurrency(summaryWith(SEVEN))) {
    for (const text of [r.recoveredShown, r.atRiskShown]) {
      assert.doesNotMatch(text, /\s/, `${r.currency} "${text}" has no spaces to break at`);
    }
  }
});

// --- rows -------------------------------------------------------------------------------------

test('INR-only merchant: one row, same figures as the headline', () => {
  const rows = revenueByCurrency(summaryWith([row('INR', 125000.5, 12, 48000, 5)]));
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0] }, {
    currency: 'INR', recoveredAmount: 125000.5, recoveredPayments: 12, atRiskAmount: 48000, atRiskPayments: 5,
    recovered: '₹1,25,000.50', atRisk: '₹48,000', recoveredShown: '₹1,25,000.50', atRiskShown: '₹48,000',
    recoveredNote: '12 payments recovered', atRiskNote: '5 payments open',
  });
});

test('4 currencies: separate rows in summary order, never added or converted', () => {
  const rows = revenueByCurrency(summaryWith(FOUR));
  assert.deepEqual(rows.map((r) => [r.currency, r.recoveredShown, r.atRiskShown]), [
    ['INR', '₹1,23,45,67,890.50', '₹3,42,910.40'],
    ['USD', '$2,750,431.07', '$98,765.43'],
    ['AED', '33,120.25', '0'],
    ['SGD', '0', '64,980.99'],
  ]);
  // Ask-identical strings kept for comparison with Ask RecoverIQ.
  assert.deepEqual(rows.map((r) => r.recovered), ['₹1,23,45,67,890.50', '$2,750,431.07', 'AED 33,120.25', 'SGD 0']);
  const text = JSON.stringify(rows);
  assert.ok(!text.includes('1,237,318') && !text.includes('1,23,73,18'), 'no cross-currency sum');
});

test('7 currencies: every currency kept, own amounts and payment counts', () => {
  const rows = revenueByCurrency(summaryWith(SEVEN));
  assert.deepEqual(rows.map((r) => r.currency), ['INR', 'USD', 'AED', 'SGD', 'EUR', 'GBP', 'CHF']);
  assert.deepEqual(rows.map((r) => r.recoveredShown), ['₹1,23,45,67,890.50', '$2,750,431.07', '33,120.25', '0', '€1,234,567.89', '£1,234,567,890.55', '987,654.32']);
  assert.deepEqual(rows.map((r) => r.atRiskNote), ['37 payments open', '9 payments open', 'No open payments', '4 payments open', '1 payment open', '2 payments open', 'No open payments']);
});

test('zero recovered and zero open states are kept and labelled; empty data falls back', () => {
  const rows = revenueByCurrency(summaryWith(FOUR));
  const aed = rows.find((r) => r.currency === 'AED');
  const sgd = rows.find((r) => r.currency === 'SGD');
  assert.deepEqual([aed.atRiskAmount, aed.atRiskNote], [0, 'No open payments']);
  assert.deepEqual([sgd.recoveredAmount, sgd.recoveredNote], [0, 'None recovered yet']);

  const empty = revenueByCurrency({ revenue: { currency: 'INR', recovered: 0, recoveredPayments: 0, atRisk: 0, atRiskPayments: 0, multipleCurrencies: false, byCurrency: [] } });
  assert.deepEqual(empty.map((r) => [r.currency, r.recoveredShown, r.atRiskShown, r.recoveredNote, r.atRiskNote]), [['INR', '₹0', '₹0', 'None recovered yet', 'No open payments']]);
  assert.deepEqual(revenueByCurrency(null), []);
  assert.deepEqual(revenueByCurrency({}), []);
});

// --- layout (source) ------------------------------------------------------------------------

const block = (start, end) => overviewSrc.slice(overviewSrc.indexOf(start), overviewSrc.indexOf(end, overviewSrc.indexOf(start)));

test('amounts are unbreakable units; rows wrap only between currencies', () => {
  assert.doesNotMatch(overviewSrc, /overflow-wrap|break-all|break-words/, 'no mid-number breaking anywhere');
  const list = block('function CurrencyAmounts', '\n}\n');
  assert.match(list, /className=\{`block whitespace-nowrap font-display/, 'each amount is nowrap');
  assert.match(list, /\{kind === 'atRisk' \? row\.atRiskShown : row\.recoveredShown\}/, 'shows the code-once display text');
  // A responsive grid of currency lines: as many columns as fit, never narrower than the longest
  // amount needs, and never wider than the card (min(100%, ...)).
  assert.match(list, /grid-cols-\[repeat\(auto-fill,minmax\(min\(100%,15rem\),1fr\)\)\]/);
  assert.match(list, /<span className="w-9 shrink-0 font-mono[^"]*">\{row\.currency\}<\/span>/, 'each line labelled with its code');
});

test('multiple currencies: both money blocks get the full row width; stat grid stays complete', () => {
  const multi = block('{multiCurrency && (', '      )}\n');
  assert.match(multi, /<div className="grid border-b border-line xl:grid-cols-2">/, 'full width, side by side only from xl');
  assert.match(multi, /Recovered revenue · by currency<\/p>\s*<CurrencyAmounts rows=\{money\} kind="recovered" \/>/);
  assert.match(multi, /Still at risk · by currency<\/p>\s*<CurrencyAmounts rows=\{money\} kind="atRisk" \/>/);
  assert.match(multi, /never added or converted/);
  // Below: the 8-tile grid across the full width (2 / 4 columns -> no empty cells); the at-risk
  // tile becomes the open-payment count, since its money is in the block above.
  assert.match(overviewSrc, /<dl className=\{`grid grid-cols-2 gap-px bg-line sm:grid-cols-4 \$\{multiCurrency \? '' : 'lg:grid-cols-2 xl:grid-cols-4'\}`\}>/);
  assert.match(overviewSrc, /label: 'Open payments',\s*value: num\(summary\.payments\.open\),/);
});

test('INR-only layout is unchanged', () => {
  assert.match(overviewSrc, /<div className=\{multiCurrency \? 'grid' : 'grid lg:grid-cols-\[minmax\(0,1\.1fr\)_minmax\(0,2fr\)\]'\}>/);
  const single = block('{!multiCurrency && (', '        )}\n');
  assert.match(single, />Recovered revenue<\/p>/);
  assert.match(single, /<p className="mt-5 font-display text-5xl leading-none tracking-tight text-paper sm:text-6xl">\s*\{ready && primary \? primary\.recovered/);
  assert.match(overviewSrc, /label: 'Still at risk',\s*value: primary \? primary\.atRisk : '—',\s*note: primary \? `\$\{num\(primary\.atRiskPayments\)\} open \$\{plural\(primary\.atRiskPayments, 'payment'\)\}` : '',/);
  // Money only from the per-currency rows; no local money arithmetic.
  assert.match(overviewSrc, /const money = revenueByCurrency\(summary\);/);
  assert.doesNotMatch(overviewSrc, /revenue\.(recovered|atRisk|currency)\b/);
  assert.doesNotMatch(overviewSrc, /formatMoney|reduce\(/);
});

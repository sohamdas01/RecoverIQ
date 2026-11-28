// Dashboard headline money, per currency. Reads GET /api/dashboard/summary `revenue` only: no
// amount is computed here. The backend sums each payment's amount once (never per case), per the
// payment's own currency, over the summary's dataset (payments with at least one case, merchant
// scoped). Different currencies are never added together or converted.
import { formatAmount, formatAmountBesideCode } from './format.js';

const count = (n) => (Number(n) || 0).toLocaleString('en-IN');
const payments = (n) => `${count(n)} ${Number(n) === 1 ? 'payment' : 'payments'}`;

/**
 * One row per currency, in the summary's order (most payments first, then by code):
 *   { currency, recoveredAmount, recoveredPayments, atRiskAmount, atRiskPayments,
 *     recovered, atRisk, recoveredShown, atRiskShown, recoveredNote, atRiskNote }
 * `recovered` / `atRisk` are formatted exactly like Ask RecoverIQ formats them; `recoveredShown` /
 * `atRiskShown` are the same figures for display beside the currency code (the code is not
 * repeated for currencies without a symbol, e.g. AED, SGD). A currency with
 * nothing recovered (or nothing open) keeps its row with a zero amount, so it is never hidden.
 * Without any payment yet, the summary's headline currency is returned with zeros.
 */
export function revenueByCurrency(summary) {
  const revenue = summary?.revenue;
  if (!revenue) return [];
  const rows = Array.isArray(revenue.byCurrency) && revenue.byCurrency.length
    ? revenue.byCurrency
    : [{
        currency: revenue.currency || 'INR',
        recoveredAmount: revenue.recovered || 0,
        recoveredPayments: revenue.recoveredPayments || 0,
        openAmount: revenue.atRisk || 0,
        openPayments: revenue.atRiskPayments || 0,
      }];
  return rows.map((r) => {
    const recoveredAmount = Number(r.recoveredAmount) || 0;
    const atRiskAmount = Number(r.openAmount) || 0;
    const recoveredPayments = Number(r.recoveredPayments) || 0;
    const atRiskPayments = Number(r.openPayments) || 0;
    return {
      currency: r.currency,
      recoveredAmount,
      recoveredPayments,
      atRiskAmount,
      atRiskPayments,
      recovered: formatAmount(recoveredAmount, r.currency),
      atRisk: formatAmount(atRiskAmount, r.currency),
      recoveredShown: formatAmountBesideCode(recoveredAmount, r.currency),
      atRiskShown: formatAmountBesideCode(atRiskAmount, r.currency),
      recoveredNote: recoveredPayments ? `${payments(recoveredPayments)} recovered` : 'None recovered yet',
      atRiskNote: atRiskPayments ? `${payments(atRiskPayments)} open` : 'No open payments',
    };
  });
}

'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { createRazorpaySimulationOrder, fetchRazorpaySimulationProducts } from '@/lib/api';
import { openRazorpayCheckout } from '@/lib/razorpay';
import { formatMoney } from '@/lib/format';

const field =
  'mt-1.5 w-full rounded-lg border border-line bg-ink px-3.5 py-2.5 text-sm text-paper placeholder:text-muted/70 focus-visible:border-signal focus-visible:outline-none';

// Real Razorpay TEST-mode purchase (feature #2). The server prices the product and creates the
// order; a failed payment reaches RecoverIQ through Razorpay's signed payment.failed webhook.
export default function RazorpayCheckoutSimulator() {
  const [catalog, setCatalog] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [productId, setProductId] = useState('');
  const [customerName, setCustomerName] = useState('Priya Sharma');
  const [customerEmail, setCustomerEmail] = useState('priya.sharma@example.com');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState(null); // { tone, title, body }

  useEffect(() => {
    let cancelled = false;
    fetchRazorpaySimulationProducts()
      .then((res) => {
        if (cancelled) return;
        setCatalog(res.data);
        setProductId(res.data.products[1]?.id || res.data.products[0]?.id || '');
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const available = catalog?.checkout?.available === true;

  const startCheckout = async (e) => {
    e.preventDefault();
    setBusy(true);
    setOutcome(null);
    try {
      const { data: order } = await createRazorpaySimulationOrder({ productId, customerName, customerEmail });
      const result = await openRazorpayCheckout(order);
      if (result.status === 'failed') {
        setOutcome({
          tone: 'hold',
          title: 'Payment failed in Razorpay',
          body: `${result.error?.description || 'The test payment failed.'} When Razorpay's payment.failed webhook arrives, RecoverIQ opens a recovery case for ${formatMoney(order.amount / 100, order.currency)}.`,
        });
      } else if (result.status === 'success') {
        setOutcome({
          tone: 'signal',
          title: 'Paid on the first try',
          body: 'There is no failed payment to recover, so no case is opened. Use a failure method to see a recovery.',
        });
      } else {
        setOutcome({ tone: 'muted', title: 'Checkout closed', body: 'Nothing was charged. The test order stays open until it expires.' });
      }
    } catch (err) {
      setOutcome({ tone: 'stop', title: 'Could not start checkout', body: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-2xl border border-line bg-ink-raised p-6 sm:p-8" aria-labelledby="rzp-sim-title">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="rzp-sim-title" className="font-display text-2xl tracking-tight text-paper">Real Razorpay test checkout</h2>
        <span className="rounded-full border border-line px-2.5 py-0.5 font-mono text-[11px] text-muted">test mode · no real money</span>
      </div>
      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted">
        Creates an actual Razorpay test order and opens Razorpay Checkout. Fail the payment and Razorpay&apos;s signed
        webhook feeds it into the same recovery pipeline as a real failure.
      </p>

      {loadError && <p role="alert" className="mt-4 rounded-lg bg-stop/10 px-3 py-2.5 text-sm text-stop">{loadError}</p>}
      {catalog && !available && (
        <p role="alert" className="mt-4 rounded-lg bg-hold/10 px-3 py-2.5 text-sm text-hold">
          Razorpay test keys are not configured on the backend (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET), so checkout is off.
        </p>
      )}

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
        <form onSubmit={startCheckout} className="space-y-4">
          <label className="block text-xs font-medium text-paper/85">
            Product (price set by the server)
            <select value={productId} onChange={(e) => setProductId(e.target.value)} className={field} disabled={!catalog}>
              {(catalog?.products || []).map((p) => (
                <option key={p.id} value={p.id}>{p.name} · {formatMoney(p.amount, p.currency)}</option>
              ))}
            </select>
          </label>
          <label className="block text-xs font-medium text-paper/85">
            Customer name
            <input value={customerName} onChange={(e) => setCustomerName(e.target.value)} className={field} required />
          </label>
          <label className="block text-xs font-medium text-paper/85">
            Customer email
            <input type="email" value={customerEmail} onChange={(e) => setCustomerEmail(e.target.value)} className={field} required />
          </label>
          <button
            type="submit"
            disabled={!available || busy || !productId}
            className="w-full rounded-full bg-signal py-2.5 text-sm font-semibold text-ink transition-colors hover:bg-paper disabled:opacity-50"
          >
            {busy ? 'Opening Razorpay…' : 'Open Razorpay test checkout'}
          </button>
        </form>

        <div className="space-y-4 text-sm">
          <div className="rounded-xl border border-line p-4">
            <p className="text-xs font-medium text-paper">Make the payment fail or succeed</p>
            <ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-muted">
              <li>UPI: <span className="font-mono text-paper/85">failure@razorpay</span> fails, <span className="font-mono text-paper/85">success@razorpay</span> succeeds.</li>
              <li>Net banking: pick any bank, then choose Failure or Success on Razorpay&apos;s test bank page.</li>
              <li>
                Cards: use the test cards in{' '}
                <a href="https://razorpay.com/docs/payments/payments/test-card-details/" target="_blank" rel="noreferrer" className="text-signal hover:text-paper">
                  Razorpay&apos;s test card list ↗
                </a>
                .
              </li>
            </ul>
          </div>
          {outcome && (
            <div
              role="status"
              className={`rounded-xl border p-4 ${outcome.tone === 'signal' ? 'border-signal/40' : outcome.tone === 'stop' ? 'border-stop/40' : outcome.tone === 'hold' ? 'border-hold/40' : 'border-line'}`}
            >
              <p className="text-sm font-medium text-paper">{outcome.title}</p>
              <p className="mt-1 text-xs leading-relaxed text-muted">{outcome.body}</p>
              {outcome.tone === 'hold' && (
                <Link href="/dashboard/cases" className="mt-2 inline-block text-xs text-signal hover:text-paper">Open recovery cases →</Link>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

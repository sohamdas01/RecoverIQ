'use client';

import React, { useCallback, useEffect, useRef, useState, use } from 'react';
import { createRecoveryCheckoutOrder, getRecoveryCheckoutStatus, getRecoveryDetails, verifyRecoveryCheckout } from '@/lib/api';
import { openRazorpayCheckout } from '@/lib/razorpay';
import { formatMoney, reasonLabel } from '@/lib/format';

// How long the page waits for Razorpay's webhook before saying "we'll confirm shortly".
const CONFIRM_POLL_MS = 2000;
const CONFIRM_TIMEOUT_MS = 60000;

function Shell({ merchantName, children }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-ink px-4 py-10 text-paper">
      <div className="w-full max-w-lg">
        <div className="mb-4 flex items-center justify-between gap-3 px-1">
          <p className="truncate text-sm font-medium text-paper">{merchantName || 'Secure checkout'}</p>
          <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted">
            <svg className="size-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16.5 10.5V7a4.5 4.5 0 10-9 0v3.5m-1 0h11a1 1 0 011 1V20a1 1 0 01-1 1h-11a1 1 0 01-1-1v-8.5a1 1 0 011-1z" />
            </svg>
            Secured by Razorpay
          </span>
        </div>
        <div className="rounded-2xl border border-line bg-ink-raised">{children}</div>
        <p className="mt-4 text-center text-[11px] text-muted">Payment recovery by RecoverIQ</p>
      </div>
    </main>
  );
}

function StatePanel({ tone, icon, title, children }) {
  const ring = tone === 'signal'
    ? 'border-signal/40 bg-signal/10 text-signal'
    : tone === 'hold'
      ? 'border-hold/40 bg-hold/10 text-hold'
      : 'border-stop/40 bg-stop/10 text-stop';
  return (
    <div className="space-y-4 p-8 text-center">
      <div className={`mx-auto flex size-12 items-center justify-center rounded-full border text-xl font-semibold ${ring}`} aria-hidden="true">
        {icon}
      </div>
      <h1 className="font-display text-3xl tracking-tight text-paper">{title}</h1>
      {children}
    </div>
  );
}

export default function CustomerRecoveryPage({ params }) {
  const { token } = use(params);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [alreadyPaid, setAlreadyPaid] = useState(false);
  const [merchantName, setMerchantName] = useState(null);
  const [details, setDetails] = useState(null);
  // 'idle' | 'opening' | 'confirming' | 'paid' | 'pending_confirmation'
  const [phase, setPhase] = useState('idle');
  const [payError, setPayError] = useState(null);
  const pollRef = useRef(null);

  useEffect(() => {
    if (!token) return undefined;
    let cancelled = false;
    getRecoveryDetails(token)
      .then((res) => {
        if (cancelled) return;
        if (res.success) {
          setDetails(res.data);
          setMerchantName(res.data.merchantName || null);
        } else if (res.code === 'ALREADY_PAID') {
          setAlreadyPaid(true);
          setMerchantName(res.merchantName || null);
        } else {
          setError(res.message || 'This recovery link is invalid or has expired.');
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || 'We could not load this payment.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  useEffect(() => () => clearTimeout(pollRef.current), []);

  // Waits for the backend to confirm the payment from Razorpay's verified webhook.
  const waitForConfirmation = useCallback(() => {
    const started = Date.now();
    const poll = async () => {
      try {
        const res = await getRecoveryCheckoutStatus(token);
        if (res.success && res.data.status === 'paid') {
          setPhase('paid');
          return;
        }
      } catch {
        // keep polling; a transient error is not a payment failure
      }
      if (Date.now() - started >= CONFIRM_TIMEOUT_MS) {
        setPhase('pending_confirmation');
        return;
      }
      pollRef.current = setTimeout(poll, CONFIRM_POLL_MS);
    };
    poll();
  }, [token]);

  const handlePay = async () => {
    setPayError(null);
    setPhase('opening');
    try {
      const orderRes = await createRecoveryCheckoutOrder(token);
      if (!orderRes.success) {
        if (orderRes.code === 'ALREADY_PAID') {
          setAlreadyPaid(true);
          return;
        }
        throw new Error(orderRes.message || 'Could not start the payment.');
      }
      const result = await openRazorpayCheckout(orderRes.data);
      if (result.status === 'dismissed') {
        setPhase('idle');
        return;
      }
      if (result.status === 'failed') {
        setPhase('idle');
        setPayError(`${result.error?.description || 'The payment did not go through.'} You can try again with another method.`);
        return;
      }
      // Checkout says it succeeded. Record the signed response, then wait for Razorpay's webhook:
      // only that confirms the payment.
      setPhase('confirming');
      const verify = await verifyRecoveryCheckout(token, result.response);
      if (!verify.success) {
        setPhase('idle');
        setPayError(verify.message || 'We could not verify this payment. If you were charged, contact the merchant.');
        return;
      }
      if (verify.data.status === 'paid') setPhase('paid');
      else waitForConfirmation();
    } catch (err) {
      setPhase('idle');
      setPayError(err.message || 'Could not start the payment.');
    }
  };

  if (loading) {
    return (
      <Shell>
        <div className="space-y-3 p-10 text-center text-paper/80" aria-busy="true">
          <div className="mx-auto size-8 animate-spin rounded-full border-4 border-line border-t-transparent" />
          <p className="text-sm">Checking your secure link…</p>
        </div>
      </Shell>
    );
  }

  if (alreadyPaid) {
    return (
      <Shell merchantName={merchantName}>
        <StatePanel tone="signal" icon="✓" title="Already paid">
          <p className="text-sm text-muted">This payment has already been completed. There is nothing more to pay.</p>
        </StatePanel>
      </Shell>
    );
  }

  if (error) {
    return (
      <Shell merchantName={merchantName}>
        <StatePanel tone="stop" icon="!" title="Link no longer active">
          <p className="text-sm text-muted">{error}</p>
          <p className="text-xs text-muted">
            For your security, payment links work once and expire after 24 hours. Contact the merchant for a new one.
          </p>
        </StatePanel>
      </Shell>
    );
  }

  const amount = formatMoney(details.amount, details.currency, { decimals: 2 });

  if (phase === 'paid') {
    return (
      <Shell merchantName={merchantName}>
        <StatePanel tone="signal" icon="✓" title="Payment received">
          <p className="text-sm text-muted">Thank you. {amount} was paid and confirmed by the bank. Your order or subscription is active again.</p>
          <p className="text-xs text-muted">This link is now closed.</p>
        </StatePanel>
      </Shell>
    );
  }

  if (phase === 'confirming' || phase === 'pending_confirmation') {
    return (
      <Shell merchantName={merchantName}>
        <StatePanel tone="hold" icon="…" title={phase === 'confirming' ? 'Confirming your payment' : 'Payment submitted'}>
          <p className="text-sm text-muted" role="status">
            {phase === 'confirming'
              ? 'Razorpay accepted your payment. We are waiting for the bank to confirm it; this usually takes a few seconds.'
              : 'We have your payment but the bank has not confirmed it yet. There is no need to pay again; the merchant will see it as soon as it is confirmed.'}
          </p>
          {phase === 'confirming' && <div className="mx-auto size-6 animate-spin rounded-full border-2 border-line border-t-hold" aria-hidden="true" />}
        </StatePanel>
      </Shell>
    );
  }

  const available = details.onlinePayment?.available !== false;

  return (
    <Shell merchantName={merchantName}>
      <div className="border-b border-line p-6 sm:p-8">
        <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted">Amount due</p>
        <p className="mt-3 font-display text-5xl leading-none tracking-tight text-paper">{amount}</p>
        <p className="mt-4 text-sm leading-relaxed text-muted">
          Hi {details.customerName}, your last payment{merchantName ? ` to ${merchantName}` : ''} didn&apos;t go through (
          <span className="text-hold">{reasonLabel(details.failureReason).toLowerCase()}</span>). Pay securely below with card, UPI or net banking.
        </p>
      </div>

      <div className="space-y-4 p-6 sm:p-8">
        {payError && (
          <p role="alert" className="rounded-lg bg-stop/10 px-3 py-2.5 text-sm text-stop">
            {payError}
          </p>
        )}
        {!available && (
          <p role="alert" className="rounded-lg bg-hold/10 px-3 py-2.5 text-sm text-hold">
            Online payment is not available right now. Please contact the merchant.
          </p>
        )}
        <button
          type="button"
          onClick={handlePay}
          disabled={!available || phase === 'opening'}
          className="w-full rounded-full bg-signal py-3 text-sm font-semibold text-ink transition-colors hover:bg-paper disabled:opacity-50"
        >
          {phase === 'opening' ? 'Opening secure checkout…' : `Pay ${amount}`}
        </button>
        <p className="text-center text-[11px] text-muted">Razorpay test mode · no real money moves</p>
      </div>
    </Shell>
  );
}

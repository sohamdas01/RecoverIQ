'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/AuthProvider';
import { fetchMerchantConfig, setRecoveryKillSwitch } from '@/lib/api';
import { createFocusReturn, handleCancelKey } from '@/lib/focus-return';

// Sidebar card: policy engine status and the merchant recovery kill switch.
// Everyone sees the status; only admins get the control. The backend enforces both.
export default function RecoveryControlCard() {
  const { isAdmin } = useAuth();
  const [settings, setSettings] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  // The Pause / Resume button is replaced by the confirmation while it is open; when the
  // confirmation closes, focus goes back to the button (not to the page body).
  const triggerRef = useRef(null);
  const [focusReturn] = useState(createFocusReturn);

  const closeConfirmation = () => {
    focusReturn.request();
    setConfirming(false);
  };

  useEffect(() => {
    if (!confirming) focusReturn.settle(triggerRef.current);
  }, [confirming, focusReturn]);

  useEffect(() => {
    let cancelled = false;
    fetchMerchantConfig()
      .then((res) => {
        if (!cancelled) setSettings(res.data);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const paused = settings?.recovery?.killSwitch?.enabled === true;
  const cooldown = settings?.recovery?.cooldown?.minutes;

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const res = await setRecoveryKillSwitch({ enabled: !paused, reason: reason.trim() });
      setSettings(res.data);
      closeConfirmation();
      setReason('');
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={`rounded-xl border px-3.5 py-3 ${paused ? 'border-stop/50 bg-stop/[0.06]' : 'border-line'}`}>
      <p className="flex items-center gap-2 text-xs text-paper">
        <span aria-hidden="true" className={`size-1.5 rounded-full ${paused ? 'bg-stop' : 'bg-signal'}`} />
        {paused ? 'Recovery paused' : 'Policy engine active'}
      </p>
      <p className="mt-1 text-[11px] leading-snug text-muted">
        {paused
          ? `No automated retries or messages run. Escalation still works.${settings.recovery.killSwitch.reason ? ` Reason: ${settings.recovery.killSwitch.reason}` : ''}`
          : `Every action is checked before it runs${cooldown ? `; retries wait ${cooldown} min between attempts` : ''}.`}
      </p>

      {isAdmin && settings && !confirming && (
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setConfirming(true)}
          className={`mt-2.5 w-full rounded-full border px-3 py-1.5 text-[11px] font-medium transition-colors ${
            paused ? 'border-signal/50 text-signal hover:bg-signal/10' : 'border-line text-paper/85 hover:border-stop hover:text-stop'
          }`}
        >
          {paused ? 'Resume recovery' : 'Pause all recovery'}
        </button>
      )}

      {isAdmin && confirming && (
        // Escape anywhere in the confirmation cancels it (and only it: the drawer stays open).
        <form onSubmit={submit} onKeyDown={(e) => handleCancelKey(e, closeConfirmation)} className="mt-2.5 space-y-2">
          <p className="text-[11px] leading-snug text-paper/85">
            {paused ? 'Automated recovery will start again for this merchant.' : 'Stops automated retries, scheduled retries and recovery messages for this merchant.'}
          </p>
          {!paused && (
            <label className="block">
              <span className="sr-only">Reason (optional)</span>
              <input
                autoFocus
                value={reason}
                maxLength={500}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Reason (optional)"
                className="w-full rounded-lg border border-line bg-ink px-2.5 py-1.5 text-[11px] text-paper placeholder:text-muted/70 focus-visible:border-signal focus-visible:outline-none"
              />
            </label>
          )}
          <div className="flex gap-1.5">
            <button type="button" onClick={closeConfirmation} autoFocus={paused} className="flex-1 rounded-full border border-line px-2 py-1.5 text-[11px] text-paper/85 hover:border-paper/60">
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className={`flex-1 rounded-full px-2 py-1.5 text-[11px] font-semibold text-ink disabled:opacity-50 ${paused ? 'bg-signal hover:bg-paper' : 'bg-stop hover:bg-paper'}`}
            >
              {saving ? 'Saving…' : paused ? 'Resume' : 'Pause'}
            </button>
          </div>
        </form>
      )}

      {error && <p role="alert" className="mt-2 text-[11px] text-stop">{error}</p>}
    </div>
  );
}

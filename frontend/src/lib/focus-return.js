// Focus return for inline confirmations that replace their trigger button while open (e.g. the
// sidebar's "Pause all recovery"). Plain helpers with no DOM or React dependency (node:test).

// request() when the confirmation is being closed by the reader; settle(trigger) after the render
// in which the trigger button is back, to focus it. A settle without a request does nothing, so
// the initial render and unrelated re-renders never move focus.
export function createFocusReturn() {
  let pending = false;
  return {
    request() {
      pending = true;
    },
    settle(trigger) {
      if (!pending) return false;
      pending = false;
      if (!trigger || typeof trigger.focus !== 'function') return false;
      trigger.focus();
      return true;
    },
    get pending() {
      return pending;
    },
  };
}

// Escape inside the confirmation cancels it. preventDefault marks the key as handled, so the
// navigation drawer's own Escape (which ignores handled events) keeps the drawer open.
export function handleCancelKey(event, cancel) {
  if (!event || event.key !== 'Escape' || event.defaultPrevented) return false;
  event.preventDefault();
  cancel();
  return true;
}

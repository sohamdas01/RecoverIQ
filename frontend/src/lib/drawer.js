// Off-canvas navigation drawer (the dashboard sidebar below the lg breakpoint). Plain helpers with
// no DOM or React dependency, so the behaviour can be tested with node:test.
//
// Below lg the sidebar is a modal navigation drawer: while open it is a labelled dialog, focus is
// kept inside it and the page behind is inert. From lg up the same element is the permanent
// sidebar: never inert, never modal, no focus trap.

export const SIDEBAR_ID = 'console-sidebar';

// Tailwind's lg breakpoint (64rem), the width from which the sidebar is permanent.
export const DESKTOP_QUERY = '(min-width: 64rem)';

export function isDesktopViewport(win = globalThis.window) {
  return Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia(DESKTOP_QUERY).matches);
}

// useSyncExternalStore subscription: calls onChange when the viewport crosses the breakpoint.
export function subscribeDesktopViewport(onChange, win = globalThis.window) {
  if (!win || typeof win.matchMedia !== 'function') return () => {};
  const mql = win.matchMedia(DESKTOP_QUERY);
  mql.addEventListener('change', onChange);
  return () => mql.removeEventListener('change', onChange);
}

// Length of the slide (Sidebar: duration-200) and the latest the exit is treated as finished if no
// transitionend arrives (e.g. the tab was hidden).
export const DRAWER_EXIT_MS = 200;
export const DRAWER_EXIT_FALLBACK_MS = DRAWER_EXIT_MS + 100;

// Drawer lifecycle: 'closed' -> 'open' -> 'closing' (the 200ms slide-out) -> 'closed'.
// Repeated or late events are no-ops: a second close while closing does not restart the exit, an
// exit end that arrives after reopening is ignored, and reopening during the exit just reopens.
export function drawerPhase(phase, action) {
  switch (action?.type) {
    case 'open':
      return 'open';
    case 'close':
      return phase === 'open' ? 'closing' : phase;
    case 'exited':
      return phase === 'closing' ? 'closed' : phase;
    case 'desktop': // the viewport grew to desktop: the drawer is the permanent sidebar now
      return 'closed';
    default:
      return phase;
  }
}

// Accessibility state for one render.
//  - modal: open on a phone/tablet width -> dialog semantics, focus trap, background inert.
//  - panel.inert: not open below lg. Applied the moment it closes, so its controls take no clicks
//    or focus during the slide-out; once the slide ends `max-lg:invisible` (drawerPanelClass) also
//    hides it, which covers the moments before hydration.
//  - shield: while it slides out, a transparent layer above the drawer takes every pointer event,
//    so a click on the still-visible drawer cannot reach the page beneath it. The page itself is
//    not inert any more (keyboard focus goes straight back to the menu button); pointer input
//    reaches it once the exit ends and the shield is removed.
export function drawerState({ phase = 'closed', desktop }) {
  const open = phase === 'open';
  const modal = open && !desktop;
  const closing = phase === 'closing' && !desktop;
  return {
    modal,
    closing,
    backgroundInert: modal,
    showBackdrop: modal || closing,
    backdropClass: closing ? 'z-[60] bg-transparent' : 'z-40 bg-ink/80 backdrop-blur-sm',
    panel: {
      inert: !desktop && !open,
      role: modal ? 'dialog' : undefined,
      'aria-modal': modal ? 'true' : undefined,
      'aria-label': modal ? 'Navigation' : undefined,
    },
  };
}

// The drawer's slide (Tailwind v4 moves it with the `translate` property) has finished.
export function isDrawerExitEnd(event, panel) {
  return Boolean(event) && event.target === panel && (event.propertyName === 'translate' || event.propertyName === 'transform');
}

// Panel classes. Closing transitions visibility together with the slide, so the panel stays
// visible while it slides out and is visibility:hidden (out of the tab order and the
// accessibility tree) when the slide ends. Opening switches visibility at once, so the controls
// can take focus straight away. Below lg only: from lg the sidebar is always shown.
export function drawerPanelClass(open) {
  return open
    ? 'translate-x-0 transition-transform'
    : 'max-lg:invisible -translate-x-full transition-[transform,translate,visibility]';
}

// What should receive focus after the modal state changed:
//  'drawer'  - it just opened: its first control;
//  'trigger' - the reader closed it (Escape, close button, a link, the backdrop): the menu button;
//  null      - nothing to do (e.g. the viewport grew to desktop and the drawer became the sidebar).
export function focusAfterModalChange({ modal, closedByUser }) {
  if (modal) return 'drawer';
  return closedByUser ? 'trigger' : null;
}

// Escape closes the drawer, unless a control inside it already handled Escape (for example the
// pause-recovery confirmation, which cancels itself on Escape).
export function isDrawerCloseKey(event) {
  return Boolean(event) && event.key === 'Escape' && !event.defaultPrevented;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// The drawer's focusable controls in tab order, skipping ones that are not rendered
// (display:none has no client rects).
export function focusablesIn(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  return Array.from(container.querySelectorAll(FOCUSABLE)).filter(
    (el) => typeof el.getClientRects !== 'function' || el.getClientRects().length > 0
  );
}

// Focus trap: the element Tab / Shift+Tab should move to instead of the browser default, or null
// to let the browser move focus normally (inside the drawer).
export function tabTrapTarget(event, focusables, active) {
  if (!event || event.key !== 'Tab' || event.defaultPrevented || !focusables.length) return null;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const index = focusables.indexOf(active);
  if (event.shiftKey) return index <= 0 ? last : null;
  return index === -1 || index === focusables.length - 1 ? first : null;
}

// On open: focus the drawer's first control.
export function focusFirstIn(container) {
  const [el] = focusablesIn(container);
  if (el && typeof el.focus === 'function') el.focus();
  return el || null;
}

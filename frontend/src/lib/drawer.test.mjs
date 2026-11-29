// Mobile navigation drawer (modal below lg, permanent sidebar from lg) and the failed-search
// announcement. The frontend test setup is node:test without a DOM renderer, so behaviour lives in
// lib/drawer.js (tested with small element doubles) and the component wiring is checked from source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DESKTOP_QUERY,
  DRAWER_EXIT_FALLBACK_MS,
  DRAWER_EXIT_MS,
  SIDEBAR_ID,
  drawerPanelClass,
  drawerPhase,
  drawerState,
  focusAfterModalChange,
  focusFirstIn,
  focusablesIn,
  isDesktopViewport,
  isDrawerCloseKey,
  isDrawerExitEnd,
  subscribeDesktopViewport,
  tabTrapTarget,
} from './drawer.js';

const src = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const sidebarSrc = src('../components/Sidebar.js');
const layoutSrc = src('../app/dashboard/layout.js');
const casesTableSrc = src('../components/CasesTable.js');
const controlCardSrc = src('../components/RecoveryControlCard.js');

// Element doubles: focus(), and a container whose querySelectorAll returns its controls in order.
function control(name, { rendered = true } = {}) {
  const node = { name, focused: 0 };
  node.focus = () => { node.focused += 1; };
  node.getClientRects = () => (rendered ? [{}] : []);
  return node;
}
function sidebarDouble({ extra = [] } = {}) {
  // The seven controls of the dashboard sidebar (+ any shown later, e.g. the pause confirmation).
  const controls = ['Home logo', 'Close navigation', 'Overview', 'Recovery cases', 'Simulator', 'Pause all recovery', 'Sign out', ...extra].map((n) => control(n));
  const drawer = { querySelectorAll: () => controls };
  return { drawer, controls };
}
const tab = (shiftKey = false) => ({ key: 'Tab', shiftKey, defaultPrevented: false });

// --- background inertness, modal semantics, desktop -------------------------------------------

test('open on mobile: modal dialog, background inert, backdrop shown', () => {
  const s = drawerState({ phase: 'open', desktop: false });
  assert.equal(s.modal, true);
  assert.equal(s.backgroundInert, true);
  assert.equal(s.showBackdrop, true);
  assert.deepEqual(s.panel, { inert: false, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Navigation' });

  // Wiring: the page column behind the drawer takes the inert flag; the drawer takes the panel attrs.
  assert.match(layoutSrc, /<div inert=\{backgroundInert\} className="flex min-w-0 flex-1 flex-col lg:pl-64">/);
  assert.match(sidebarSrc, /inert=\{panel\.inert\}\s*role=\{panel\.role\}\s*aria-modal=\{panel\['aria-modal'\]\}\s*aria-label=\{panel\['aria-label'\]\}/);
  assert.match(sidebarSrc, /\{showBackdrop && \(\s*<div aria-hidden="true" onClick=\{onClose\} className=\{`fixed inset-0 lg:hidden \$\{backdropClass\}`\}/);
  assert.equal(s.backdropClass, 'z-40 bg-ink/80 backdrop-blur-sm', 'same dimmed backdrop as before, under the drawer');
  // Ordinary navigation links: no ARIA menu roles.
  assert.doesNotMatch(sidebarSrc + layoutSrc, /role=["']menu(item)?["']/);
});

test('closing: drawer controls non-interactive at once, pointer shield over the exit animation', () => {
  const s = drawerState({ phase: 'closing', desktop: false });
  assert.equal(s.closing, true);
  assert.equal(s.modal, false, 'no dialog semantics or focus trap once closing');
  assert.equal(s.panel.inert, true, 'drawer controls take no focus or keyboard input from the first moment');
  assert.equal(s.panel.role, undefined);
  assert.equal(s.backgroundInert, false, 'keyboard focus can go straight back to the menu button');
  assert.equal(s.showBackdrop, true, 'a shield stays mounted during the slide-out');
  // The shield sits above the drawer (z-50) and is transparent: clicks anywhere, including on the
  // still-visible sliding drawer, land on it and reach no page control; the look is unchanged
  // (the dimmed backdrop still disappears the moment the drawer closes).
  assert.equal(s.backdropClass, 'z-[60] bg-transparent');
  assert.match(sidebarSrc, /<aside[\s\S]*?className=\{`fixed inset-y-0 left-0 z-50 /);
  // Clicking the shield is harmless: closing again is a no-op (see the lifecycle test).
  assert.equal(drawerPhase('closing', { type: 'close' }), 'closing');
});

test('after the exit transition: shield removed, page interactive again, drawer hidden', () => {
  const s = drawerState({ phase: 'closed', desktop: false });
  assert.equal(s.showBackdrop, false);
  assert.equal(s.backgroundInert, false);
  assert.equal(s.panel.inert, true);

  const closed = drawerPanelClass(false).split(' ');
  assert.ok(closed.includes('max-lg:invisible') && closed.includes('-translate-x-full'));
  // Tailwind v4 slides with the `translate` property, so it must be in the transition list.
  assert.ok(closed.includes('transition-[transform,translate,visibility]'), 'slide animates and is visible until it ends');
  assert.ok(!closed.includes('invisible'), 'only below lg');
  const open = drawerPanelClass(true).split(' ');
  assert.ok(open.includes('translate-x-0') && !open.some((c) => c.includes('visibility') || c.includes('invisible')));
  assert.match(sidebarSrc, /duration-200 ease-in-out lg:translate-x-0 \$\{drawerPanelClass\(isOpen\)\}/, 'same 200ms slide');
  assert.equal(DRAWER_EXIT_MS, 200);
});

test('exit ends on the drawer\u2019s own slide transitionend, or the fallback timer', () => {
  const panel = { id: SIDEBAR_ID };
  assert.equal(isDrawerExitEnd({ target: panel, propertyName: 'translate' }, panel), true);
  assert.equal(isDrawerExitEnd({ target: panel, propertyName: 'transform' }, panel), true);
  assert.equal(isDrawerExitEnd({ target: panel, propertyName: 'visibility' }, panel), false);
  assert.equal(isDrawerExitEnd({ target: { id: 'a child button' }, propertyName: 'translate' }, panel), false, 'bubbled child transitions ignored');
  assert.equal(isDrawerExitEnd(null, panel), false);
  assert.ok(DRAWER_EXIT_FALLBACK_MS > DRAWER_EXIT_MS);
  // Wiring: listener + fallback timer only while closing, both cleaned up.
  assert.match(layoutSrc, /if \(!closing\) return undefined;/);
  assert.match(layoutSrc, /if \(isDrawerExitEnd\(e, panel\)\) dispatch\(\{ type: 'exited' \}\);/);
  assert.match(layoutSrc, /setTimeout\(\(\) => dispatch\(\{ type: 'exited' \}\), DRAWER_EXIT_FALLBACK_MS\)/);
  assert.match(layoutSrc, /panel\?\.removeEventListener\('transitionend', onEnd\);\s*clearTimeout\(timer\);/);
});

test('drawer lifecycle handles repeated and late events safely', () => {
  let phase = 'closed';
  const run = (type) => { phase = drawerPhase(phase, { type }); return phase; };
  assert.equal(run('close'), 'closed', 'closing a closed drawer does nothing');
  assert.equal(run('exited'), 'closed');
  assert.equal(run('open'), 'open');
  assert.equal(run('close'), 'closing');
  assert.equal(run('close'), 'closing', 'a second close (e.g. Escape + backdrop) does not restart the exit');
  assert.equal(run('open'), 'open', 'reopening during the exit reopens');
  assert.equal(run('exited'), 'open', 'a late exit end after reopening is ignored');
  assert.equal(run('close'), 'closing');
  assert.equal(run('exited'), 'closed');
  assert.equal(run('exited'), 'closed', 'transitionend + fallback timer both firing is harmless');
  assert.equal(drawerPhase('closing', { type: 'desktop' }), 'closed');
  assert.equal(drawerPhase('open', { type: 'unknown' }), 'open');
  assert.equal(drawerPhase('open', undefined), 'open');
});

test('desktop: permanent sidebar is never inert, modal or trapped', () => {
  for (const phase of ['closed', 'open', 'closing']) {
    const s = drawerState({ phase, desktop: true });
    assert.equal(s.modal, false);
    assert.equal(s.closing, false, 'no exit shield on desktop');
    assert.equal(s.backgroundInert, false);
    assert.equal(s.showBackdrop, false);
    assert.deepEqual(s.panel, { inert: false, role: undefined, 'aria-modal': undefined, 'aria-label': undefined });
    assert.equal(focusAfterModalChange({ modal: s.modal, closedByUser: false }), null, 'no focus moves on desktop');
  }
  // Server render assumes desktop (nothing inert before hydration), and the Sidebar default too.
  assert.match(layoutSrc, /const desktopOnServer = \(\) => true;/);
  assert.match(sidebarSrc, /export default function Sidebar\(\{ phase = 'closed', onClose, desktop = true \}\)/);
  // The shield and backdrop are below-lg only even if rendered.
  assert.match(sidebarSrc, /className=\{`fixed inset-0 lg:hidden \$\{backdropClass\}`\}/);
});

test('viewport changes: breakpoint tracked; growing to desktop drops the drawer state', () => {
  assert.equal(DESKTOP_QUERY, '(min-width: 64rem)'); // Tailwind lg
  const listeners = new Set();
  let matches = false;
  const win = {
    matchMedia: (q) => {
      assert.equal(q, DESKTOP_QUERY);
      return { matches, addEventListener: (_t, fn) => listeners.add(fn), removeEventListener: (_t, fn) => listeners.delete(fn) };
    },
  };
  assert.equal(isDesktopViewport(win), false);
  let changes = 0;
  const unsubscribe = subscribeDesktopViewport(() => { changes += 1; }, win);
  matches = true;
  listeners.forEach((fn) => fn());
  assert.equal(changes, 1);
  assert.equal(isDesktopViewport(win), true);
  unsubscribe();
  assert.equal(listeners.size, 0, 'listener removed');
  assert.equal(isDesktopViewport(undefined), false);
  assert.doesNotThrow(() => subscribeDesktopViewport(() => {}, undefined)());

  assert.match(layoutSrc, /useSyncExternalStore\(subscribeDesktopViewport, desktopOnClient, desktopOnServer\)/);
  assert.match(layoutSrc, /if \(desktop && phase !== 'closed'\) dispatch\(\{ type: 'desktop' \}\);/);
  // Closing because of the viewport is not a user close: focus is not pulled to the (hidden) trigger.
  assert.equal(focusAfterModalChange({ modal: false, closedByUser: false }), null);
});

test('aria-expanded / aria-controls still point the trigger at the drawer', () => {
  assert.equal(SIDEBAR_ID, 'console-sidebar');
  assert.match(sidebarSrc, /id=\{SIDEBAR_ID\}/);
  assert.match(layoutSrc, /aria-expanded=\{isSidebarOpen\}/);
  assert.match(layoutSrc, /aria-controls=\{SIDEBAR_ID\}/);
});

// --- focus trap -------------------------------------------------------------------------------

test('opening moves focus to the first drawer control', () => {
  const { drawer, controls } = sidebarDouble();
  assert.equal(focusAfterModalChange({ modal: true, closedByUser: false }), 'drawer');
  assert.equal(focusFirstIn(drawer), controls[0]);
  assert.equal(controls[0].focused, 1);
  assert.equal(focusFirstIn(null), null);
});

test('Tab from the last control wraps to the first; Shift+Tab from the first wraps to the last', () => {
  const { drawer, controls } = sidebarDouble();
  const list = focusablesIn(drawer);
  const first = controls[0];
  const last = controls[6]; // Sign out
  assert.equal(tabTrapTarget(tab(), list, last), first);
  assert.equal(tabTrapTarget(tab(true), list, first), last);
  // In the middle the browser moves focus normally (still inside the drawer).
  assert.equal(tabTrapTarget(tab(), list, controls[3]), null);
  assert.equal(tabTrapTarget(tab(true), list, controls[3]), null);
  // Focus somewhere outside (e.g. on the body after a click): pulled back in.
  assert.equal(tabTrapTarget(tab(), list, { name: 'body' }), first);
  assert.equal(tabTrapTarget(tab(true), list, { name: 'body' }), last);
  // Other keys / already-handled events are left alone.
  assert.equal(tabTrapTarget({ key: 'Enter', shiftKey: false }, list, last), null);
  assert.equal(tabTrapTarget({ ...tab(), defaultPrevented: true }, list, last), null);
  assert.equal(tabTrapTarget(tab(), [], null), null);
});

test('focus trap follows controls that appear or are not rendered', () => {
  // The pause confirmation adds Cancel / Pause at the end; the trap wraps from the new last control.
  const { drawer, controls } = sidebarDouble({ extra: ['Cancel', 'Pause'] });
  const list = focusablesIn(drawer);
  assert.equal(tabTrapTarget(tab(), list, controls[8]), controls[0]);
  assert.equal(tabTrapTarget(tab(), list, controls[6]), null, 'Sign out is no longer the last');
  // Controls with no layout box (display:none) are skipped.
  const hidden = control('hidden', { rendered: false });
  assert.deepEqual(focusablesIn({ querySelectorAll: () => [hidden, controls[0]] }), [controls[0]]);
  assert.deepEqual(focusablesIn(null), []);
  // The trap reads the controls at every Tab press, so it stays current.
  assert.match(layoutSrc, /tabTrapTarget\(e, focusablesIn\(drawer\), document\.activeElement\)/);
});

// --- Escape, closing and focus restoration ----------------------------------------------------

test('Escape closes the drawer unless a control inside already handled it', () => {
  assert.equal(isDrawerCloseKey({ key: 'Escape', defaultPrevented: false }), true);
  assert.equal(isDrawerCloseKey({ key: 'Escape', defaultPrevented: true }), false);
  assert.equal(isDrawerCloseKey({ key: 'Tab', defaultPrevented: false }), false);
  assert.equal(isDrawerCloseKey(null), false);
  assert.match(layoutSrc, /if \(isDrawerCloseKey\(e\)\) \{\s*closeSidebar\(\);/);
  // Listener only while the modal is open, and removed afterwards.
  assert.match(layoutSrc, /if \(target !== 'drawer'\) return undefined;/);
  assert.match(layoutSrc, /return \(\) => window\.removeEventListener\('keydown', onKey\);/);
  // The pause confirmation handles its own Escape (cancel) without closing the drawer.
  assert.match(controlCardSrc, /<form onSubmit=\{submit\} onKeyDown=\{\(e\) => handleCancelKey\(e, closeConfirmation\)\}/);
});

test('every close path (Escape, close button, links, backdrop) restores focus to the trigger', () => {
  assert.equal(focusAfterModalChange({ modal: false, closedByUser: true }), 'trigger');
  // All paths call the same closeSidebar, which marks a user close while the modal is open.
  assert.match(layoutSrc, /<Sidebar phase=\{phase\} desktop=\{desktop\} onClose=\{closeSidebar\} \/>/);
  assert.match(layoutSrc, /dispatch\(\{ type: 'close' \}\); \/\/ no-op if already closing or closed/);
  assert.match(layoutSrc, /if \(modalRef\.current\) closedByUserRef\.current = true;/);
  assert.equal((sidebarSrc.match(/onClick=\{onClose\}/g) || []).length, 3, 'backdrop, close button, nav links');
  // Focus moves in the effect, after the render that removed `inert` from the page behind,
  // because an inert trigger cannot take focus.
  assert.match(layoutSrc, /if \(target === 'trigger'\) menuButtonRef\.current\?\.focus\(\);/);
});

// --- failed search announcement (unchanged) ---------------------------------------------------

test('failed new search is announced once, with its search context, retry kept', () => {
  const start = casesTableSrc.indexOf('{!loading && error && cases.length === 0 && (');
  assert.ok(start > 0);
  const block = casesTableSrc.slice(start, casesTableSrc.indexOf('{!loading && !error && rows.length === 0', start));
  const alert = block.slice(block.indexOf('<div role="alert" aria-atomic="true">'), block.indexOf('</div>'));
  assert.ok(alert.length > 0, 'the failure is in a role="alert" live region');
  assert.match(alert, /Could not load results for \$\{describeQuery\(server\.query\)\}\./, 'names the failed search');
  assert.match(alert, /\{error\}/, 'includes the reason');
  assert.doesNotMatch(alert, /Try again/, 'the retry button is not read out as part of the alert');
  assert.match(block, /onClick=\{onRetry\}[\s\S]*Try again/, 'retry is still offered');
  assert.equal((block.match(/role="alert"/g) || []).length, 1);
  assert.match(casesTableSrc, /display\?\.refreshError && \(\s*<div role="alert"/, 'failed-refresh banner unchanged');
});

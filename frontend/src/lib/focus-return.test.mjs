// "Pause all recovery" confirmation in the sidebar: focus returns to its trigger, Escape cancels
// only the confirmation. No DOM renderer in this setup: the behaviour lives in lib/focus-return.js
// (tested with doubles) and the wiring is checked from source. Nothing here calls the pause API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFocusReturn, handleCancelKey } from './focus-return.js';
import { drawerPhase, focusablesIn, isDrawerCloseKey, tabTrapTarget } from './drawer.js';

const cardSrc = readFileSync(new URL('../components/RecoveryControlCard.js', import.meta.url), 'utf8');

function button(name) {
  const node = { name, focused: 0 };
  node.focus = () => { node.focused += 1; };
  node.getClientRects = () => [{}];
  return node;
}
function keyEvent(key) {
  return { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
}

// Simulates the card: confirming flag, trigger replaced by the form while open, and the effect
// that runs after each render (settle with whatever trigger element is mounted now).
function cardDouble() {
  const focusReturn = createFocusReturn();
  const state = { confirming: false, trigger: button('Pause all recovery'), pauseCalls: 0 };
  const render = () => {
    if (!state.confirming) {
      state.trigger = button('Pause all recovery'); // React mounts a new button element
      focusReturn.settle(state.trigger);
    }
  };
  const open = () => { state.confirming = true; state.trigger = null; render(); };
  const closeConfirmation = () => { focusReturn.request(); state.confirming = false; render(); };
  return { state, open, closeConfirmation, focusReturn };
}

test('Cancel restores focus to the Pause all recovery trigger', () => {
  const card = cardDouble();
  card.open();
  assert.equal(card.state.trigger, null, 'trigger replaced by the confirmation');
  card.closeConfirmation(); // Cancel
  assert.equal(card.state.confirming, false);
  assert.equal(card.state.trigger.focused, 1, 'the re-mounted trigger gets focus, not BODY');
  assert.equal(card.state.pauseCalls, 0, 'Cancel never pauses');
  // Wiring: the trigger carries the ref; Cancel is a plain button that only closes.
  assert.match(cardSrc, /<button\s+ref=\{triggerRef\}\s+type="button"\s+onClick=\{\(\) => setConfirming\(true\)\}/);
  assert.match(cardSrc, /<button type="button" onClick=\{closeConfirmation\}/);
  assert.match(cardSrc, /useEffect\(\(\) => \{\s*if \(!confirming\) focusReturn\.settle\(triggerRef\.current\);\s*\}, \[confirming, focusReturn\]\);/);
});

test('Escape restores focus to the trigger and does not close the drawer', () => {
  const card = cardDouble();
  card.open();
  const event = keyEvent('Escape');
  assert.equal(handleCancelKey(event, card.closeConfirmation), true);
  assert.equal(card.state.confirming, false);
  assert.equal(card.state.trigger.focused, 1);
  // The same keydown then reaches the drawer's window listener: already handled, so it stays open.
  assert.equal(event.defaultPrevented, true);
  assert.equal(isDrawerCloseKey(event), false);
  assert.equal(drawerPhase('open', isDrawerCloseKey(event) ? { type: 'close' } : undefined), 'open');
  // Escape is handled on the whole form (reason input, Cancel and Pause buttons alike).
  assert.match(cardSrc, /<form onSubmit=\{submit\} onKeyDown=\{\(e\) => handleCancelKey\(e, closeConfirmation\)\}/);
  assert.doesNotMatch(cardSrc, /<input[^>]*onKeyDown/, 'no separate input-only Escape handler left');
});

test('other keys and already-handled Escape are left alone', () => {
  let cancels = 0;
  assert.equal(handleCancelKey(keyEvent('Enter'), () => { cancels += 1; }), false);
  const handled = keyEvent('Escape');
  handled.preventDefault();
  assert.equal(handleCancelKey(handled, () => { cancels += 1; }), false);
  assert.equal(handleCancelKey(null, () => { cancels += 1; }), false);
  assert.equal(cancels, 0);
});

test('focus only moves when the confirmation was closed, never on other renders', () => {
  const focusReturn = createFocusReturn();
  const trigger = button('Pause all recovery');
  assert.equal(focusReturn.settle(trigger), false, 'initial render: no focus move');
  assert.equal(trigger.focused, 0);
  focusReturn.request();
  assert.equal(focusReturn.pending, true);
  assert.equal(focusReturn.settle(null), false, 'trigger not rendered (e.g. not admin): nothing to focus');
  assert.equal(focusReturn.pending, false, 'request consumed');
  assert.equal(focusReturn.settle(trigger), false, 'a later re-render does not steal focus');
  assert.equal(trigger.focused, 0);
});

test('confirmation controls stay inside the drawer focus trap', () => {
  const ids = ['Home logo', 'Close navigation', 'Overview', 'Recovery cases', 'Simulator', 'Reason (optional)', 'Cancel', 'Pause', 'Sign out'];
  const controls = ids.map(button);
  const list = focusablesIn({ querySelectorAll: () => controls });
  assert.equal(list.length, 9, 'Reason, Cancel and Pause are read at each Tab press');
  const at = (name) => controls[ids.indexOf(name)];
  assert.equal(tabTrapTarget({ key: 'Tab', shiftKey: false }, list, at('Pause')), null, 'Tab moves on to Sign out normally');
  assert.equal(tabTrapTarget({ key: 'Tab', shiftKey: false }, list, at('Sign out')), at('Home logo'));
  assert.equal(tabTrapTarget({ key: 'Tab', shiftKey: true }, list, at('Home logo')), at('Sign out'));
});

test('existing confirmation behaviour is preserved', () => {
  // Pause still requires the explicit submit; the API is only called from submit().
  assert.equal((cardSrc.match(/setRecoveryKillSwitch\(/g) || []).length, 1);
  assert.match(cardSrc, /const submit = async \(e\) => \{\s*e\.preventDefault\(\);/);
  assert.match(cardSrc, /<form onSubmit=\{submit\}/);
  assert.match(cardSrc, /\{saving \? 'Saving…' : paused \? 'Resume' : 'Pause'\}/);
  // The reason field still takes focus when pausing; Cancel takes it when resuming (no field).
  assert.match(cardSrc, /<input\s+autoFocus/);
  assert.match(cardSrc, /onClick=\{closeConfirmation\} autoFocus=\{paused\}/);
  // A successful save also closes through closeConfirmation, so focus lands on the updated button.
  assert.match(cardSrc, /setSettings\(res\.data\);\s*closeConfirmation\(\);/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MODIFY_ACTIONS,
  DEFAULT_MODIFY_ACTION,
  MESSAGE_CHANNELS,
  DEFAULT_MESSAGE_CHANNEL,
  buildModifiedParams,
  isModifyAction,
} from './modify-actions.js';

// backend/services/policy/policy.types.js SUPPORTED_ACTIONS
const BACKEND_SUPPORTED_ACTIONS = ['attempt_recovery', 'send_recovery_message', 'schedule_retry', 'escalate_to_human', 'log_outcome'];

test('every Change Action option is an action the backend accepts', () => {
  for (const { value, label } of MODIFY_ACTIONS) {
    assert.ok(BACKEND_SUPPORTED_ACTIONS.includes(value), value);
    assert.ok(label && label.length > 0);
  }
});

test('send_recovery_message is offered, and is the default', () => {
  assert.ok(isModifyAction('send_recovery_message'));
  assert.equal(DEFAULT_MODIFY_ACTION, 'send_recovery_message');
});

test('direct retries are never offered (attempt_recovery, or schedule_retry which runs one later)', () => {
  assert.equal(isModifyAction('attempt_recovery'), false);
  assert.equal(isModifyAction('schedule_retry'), false);
});

test('the old menu values the backend rejected are gone', () => {
  for (const old of ['RETRY_WITH_DISCOUNT', 'SWITCH_GATEWAY', 'SCHEDULE_RETRY', 'REQUEST_NEW_PAYMENT_METHOD', 'OFFER_ALTERNATIVE_GATEWAY']) {
    assert.equal(isModifyAction(old), false, old);
    assert.deepEqual(buildModifiedParams(old, { channel: 'email' }), { error: 'Choose one of the listed actions.' });
  }
});

test('send_recovery_message sends only a channel the backend allows', () => {
  assert.deepEqual(MESSAGE_CHANNELS.map((c) => c.value), ['email', 'sms', 'whatsapp']);
  assert.equal(DEFAULT_MESSAGE_CHANNEL, 'email');
  for (const channel of ['email', 'sms', 'whatsapp']) {
    assert.deepEqual(buildModifiedParams('send_recovery_message', { channel }), { params: { channel } });
  }
  for (const channel of ['in_app', '', undefined, 'EMAIL']) {
    assert.ok(buildModifiedParams('send_recovery_message', { channel }).error, String(channel));
  }
});

test('escalation and closing the case send no parameters', () => {
  assert.deepEqual(buildModifiedParams('escalate_to_human', { channel: 'sms' }), { params: {} });
  assert.deepEqual(buildModifiedParams('log_outcome'), { params: {} });
});

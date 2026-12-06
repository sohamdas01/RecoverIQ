// Human Review "Change the action": the actions a reviewer can switch a case to, and the parameters
// sent with each. Every value is an action the backend accepts (SUPPORTED_ACTIONS in
// backend/services/policy/policy.types.js) and can actually carry out; the parameters are the ones
// ReviewService.validateModifiedParameters and RecoveryExecutorClient.sanitizeParameters accept.
//
// Not offered:
//  - attempt_recovery: a direct payment retry is always refused at execution
//    (RULE_DIRECT_RETRY_DISABLED). Payments are collected only through the recovery link.
//  - schedule_retry: its job re-runs the case as a direct retry (attempt_recovery) when it falls due,
//    which is refused for the same reason.

export const MODIFY_ACTIONS = Object.freeze([
  Object.freeze({ value: 'send_recovery_message', label: 'Create a recovery link' }),
  Object.freeze({ value: 'escalate_to_human', label: 'Escalate to a team member' }),
  Object.freeze({ value: 'log_outcome', label: 'Close the case without recovery' }),
]);

export const DEFAULT_MODIFY_ACTION = 'send_recovery_message';

// Channels the backend accepts for send_recovery_message.
export const MESSAGE_CHANNELS = Object.freeze([
  Object.freeze({ value: 'email', label: 'Email' }),
  Object.freeze({ value: 'sms', label: 'SMS' }),
  Object.freeze({ value: 'whatsapp', label: 'WhatsApp' }),
]);

export const DEFAULT_MESSAGE_CHANNEL = 'email';

// send_recovery_message only creates the link and its records; the channel is stored, nothing is delivered.
export const CHANNEL_FIELD_LABEL = 'Channel to record';
export const CHANNEL_FIELD_NOTE = 'No email, SMS or WhatsApp message is sent.';

export const isModifyAction = (action) => MODIFY_ACTIONS.some((a) => a.value === action);

/**
 * The modifiedParams to send for the chosen action, or a message to show the reviewer.
 * @param {string} action
 * @param {{ channel?: string }} [inputs]
 * @returns {{ params: Object } | { error: string }}
 */
export function buildModifiedParams(action, { channel } = {}) {
  if (!isModifyAction(action)) return { error: 'Choose one of the listed actions.' };
  if (action === 'send_recovery_message') {
    if (!MESSAGE_CHANNELS.some((c) => c.value === channel)) return { error: 'Choose a channel to record: Email, SMS or WhatsApp.' };
    return { params: { channel } };
  }
  // escalate_to_human and log_outcome need no parameters; the required reason is sent with the change.
  return { params: {} };
}

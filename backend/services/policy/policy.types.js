/**
 * RecoverIQ Policy Engine Types & Constants
 * Phase 5 - Step 1: Formal Policy Engine
 */

export const POLICY_VERSION = 'v1';

export const POLICY_DECISIONS = {
  ALLOW: 'ALLOW',
  REQUIRE_APPROVAL: 'REQUIRE_APPROVAL',
  BLOCK: 'BLOCK',
};

export const RULE_IDS = {
  // BLOCK rules (Highest precedence)
  TERMINAL_STATE_RECOVERED: 'RULE_TERMINAL_STATE_RECOVERED',
  TERMINAL_STATE_ABANDONED: 'RULE_TERMINAL_STATE_ABANDONED',
  FRAUD_BLOCK: 'RULE_FRAUD_BLOCK',
  UNSUPPORTED_ACTION: 'RULE_UNSUPPORTED_ACTION',
  INVALID_STATE: 'RULE_INVALID_STATE',
  MERCHANT_KILL_SWITCH: 'RULE_MERCHANT_KILL_SWITCH',
  RETRY_COOLDOWN: 'RULE_RETRY_COOLDOWN',
  RECOVERY_CONTROLS_UNAVAILABLE: 'RULE_RECOVERY_CONTROLS_UNAVAILABLE',
  // Execution time only: a direct automated payment retry is never run (see DIRECT_RETRY_DISABLED_REASON).
  DIRECT_RETRY_DISABLED: 'RULE_DIRECT_RETRY_DISABLED',

  // REQUIRE_APPROVAL rules (Medium precedence)
  MAX_AMOUNT_CEILING: 'RULE_MAX_AMOUNT_CEILING',
  MAX_RETRIES_EXCEEDED: 'RULE_MAX_RETRIES_EXCEEDED',
  HIGH_VALUE_LOW_CONFIDENCE: 'RULE_HIGH_VALUE_LOW_CONFIDENCE',
  CARD_EXPIRED_MISMATCH: 'RULE_CARD_EXPIRED_MISMATCH',

  // ALLOW rules (Lowest precedence)
  POLICY_CLEAR: 'RULE_POLICY_CLEAR',
};

export const SUPPORTED_ACTIONS = [
  'attempt_recovery',
  'send_recovery_message',
  'schedule_retry',
  'escalate_to_human',
  'log_outcome',
];

// Feature #15. Actions that move money or contact the customer without a person in the loop:
// blocked while a merchant's kill switch is on.
export const AUTOMATED_RECOVERY_ACTIONS = Object.freeze(['attempt_recovery', 'schedule_retry', 'send_recovery_message']);
// Still allowed while the kill switch is on.
export const ALWAYS_ALLOWED_ACTIONS = Object.freeze(['escalate_to_human', 'log_outcome']);
// Actions that are an actual payment attempt, and so subject to the retry cooldown.
export const COOLDOWN_ACTIONS = Object.freeze(['attempt_recovery']);

// RecoverIQ has no authorized way to charge a customer directly: money is collected only through the
// signed recovery link + Razorpay Checkout, and a payment counts as recovered only when a verified
// Razorpay webhook confirms it. So a direct automated retry (`attempt_recovery`) is refused at
// execution, before the retry cooldown is claimed, and never changes the payment's status.
export const DIRECT_RETRY_DISABLED_REASON =
  'Direct automated payment retry is disabled. Use the signed recovery link and verified Razorpay webhook flow.';

export const DECISION_PRECEDENCE = {
  [POLICY_DECISIONS.BLOCK]: 3,
  [POLICY_DECISIONS.REQUIRE_APPROVAL]: 2,
  [POLICY_DECISIONS.ALLOW]: 1,
};

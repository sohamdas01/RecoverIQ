import { RULE_IDS, DIRECT_RETRY_DISABLED_REASON } from '../policy/policy.types.js';

/**
 * `attempt_recovery`: a direct automated payment retry.
 *
 * Disabled, fail closed. RecoverIQ has no authorized mechanism to charge a customer directly, and
 * having API credentials is not proof that a payment was taken. Money is collected only through the
 * signed recovery link + Razorpay Checkout, and only a verified Razorpay webhook marks a payment
 * recovered (services/payments/razorpay-payments.service.js).
 *
 * This always refuses, whatever the parameters or configured keys: it contacts no gateway, writes
 * nothing, and never changes the payment's status or attempt count. It is safe to call directly;
 * executeTool() turns the refusal into a blocked execution.
 *
 * @returns {Promise<{ success: false, status: 'blocked', blocked: true, ruleId: string, reason: string, message: string }>}
 */
export async function executeAttemptRecovery(params = {}) {
  console.warn(`[Tool: attempt_recovery] Refused for transaction ${params.transactionId}: direct automated payment retry is disabled.`);
  return {
    success: false,
    status: 'blocked',
    blocked: true,
    ruleId: RULE_IDS.DIRECT_RETRY_DISABLED,
    reason: DIRECT_RETRY_DISABLED_REASON,
    message: DIRECT_RETRY_DISABLED_REASON,
  };
}

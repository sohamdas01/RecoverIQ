import { executeAttemptRecovery } from './attempt-recovery.tool.js';
import { executeScheduleRetry } from './schedule-retry.tool.js';
import { executeSendRecoveryMessage } from './send-recovery-message.tool.js';
import { executeEscalateToHuman } from './escalate-to-human.tool.js';
import { executeLogOutcome } from './log-outcome.tool.js';
import { enforceAtExecution, killSwitchRefusal } from '../policy/recovery-controls.js';
import { RULE_IDS, DIRECT_RETRY_DISABLED_REASON } from '../policy/policy.types.js';
import { getTransactionById } from '../../db/queries/transactions.queries.js';

const SETTLED = new Set(['recovered', 'abandoned']);

const blockedResult = (toolName, { ruleId, reason, nextEligibleAt = null, ...extra }) => ({
  success: false,
  toolName,
  blocked: true,
  output: { blocked: true, ruleId, reason, nextEligibleAt, ...extra },
  error: reason,
});

/**
 * A direct automated payment retry is always refused (see attempt-recovery.tool.js). Nothing here
 * claims the retry cooldown or touches the payment: a retry that never reached a gateway must not
 * use up a payment-attempt slot. Only the reason differs, so each refusal is reported accurately:
 *  1. the merchant paused recovery  -> RULE_MERCHANT_KILL_SWITCH (read-only check)
 *  2. the payment is already settled -> RULE_TERMINAL_STATE_* (alreadySettled, as before)
 *  3. otherwise                      -> RULE_DIRECT_RETRY_DISABLED
 * Any error while reading the state still ends in a refusal.
 */
async function refuseDirectPaymentRetry(params = {}) {
  const toolName = 'attempt_recovery';
  try {
    const paused = await killSwitchRefusal(toolName, params.transactionId);
    if (paused) return blockedResult(toolName, paused);

    const current = params.transactionId ? (await getTransactionById(params.transactionId))?.transaction : null;
    if (current && SETTLED.has(current.status)) {
      const reason = `Payment is already ${current.status}; no charge was attempted.`;
      return blockedResult(toolName, {
        ruleId: current.status === 'abandoned' ? RULE_IDS.TERMINAL_STATE_ABANDONED : RULE_IDS.TERMINAL_STATE_RECOVERED,
        reason,
        alreadySettled: true,
        transactionStatus: current.status,
      });
    }
  } catch (err) {
    console.warn(`[Tool Executor] attempt_recovery pre-checks failed (${err.message}); refusing the direct retry.`);
  }

  const refusal = await executeAttemptRecovery(params);
  return blockedResult(toolName, { ruleId: refusal.ruleId, reason: refusal.reason, directRetryDisabled: true });
}

export async function executeTool(toolName, params) {
  try {
    // Direct automated payment retries are disabled: refused before the execution gate, so the
    // retry cooldown is never claimed for an attempt that cannot happen.
    if (toolName === 'attempt_recovery') return await refuseDirectPaymentRetry(params);

    // Feature #15: last backend check before anything runs. Re-reads the merchant kill switch and,
    // for a payment attempt, atomically claims the retry cooldown, so neither can be bypassed by a
    // stale policy decision or by two requests racing for the same payment.
    const gate = await enforceAtExecution(toolName, params);
    if (!gate.allowed) {
      return {
        success: false,
        toolName,
        blocked: true,
        output: { blocked: true, ruleId: gate.ruleId, reason: gate.reason, nextEligibleAt: gate.nextEligibleAt || null },
        error: gate.reason,
      };
    }

    switch (toolName) {
      case 'schedule_retry': {
        const result = await executeScheduleRetry(params);
        return {
          success: result.scheduled,
          toolName: 'schedule_retry',
          output: result,
        };
      }

      case 'send_recovery_message': {
        const result = await executeSendRecoveryMessage(params);
        return {
          // Succeeds when the recovery link exists. Whether the email was accepted is reported
          // separately (output.sent, output.delivery), so a refused email never reads as delivered.
          success: result.linkCreated === true,
          toolName: 'send_recovery_message',
          output: result,
          error: result.error,
        };
      }

      case 'escalate_to_human': {
        const result = await executeEscalateToHuman(params);
        return {
          success: true,
          toolName: 'escalate_to_human',
          output: result,
        };
      }

      case 'log_outcome': {
        const result = await executeLogOutcome(params);
        return {
          success: result.logged,
          toolName: 'log_outcome',
          output: result,
        };
      }

      default:
        throw new Error(`Unrecognized MCP tool: ${toolName}`);
    }
  } catch (error) {
    console.error(`[Tool Executor] Execution failed for ${toolName}:`, error);
    if (toolName === 'attempt_recovery') {
      // Never reported as a failed payment attempt: no attempt was made.
      return blockedResult(toolName, { ruleId: RULE_IDS.DIRECT_RETRY_DISABLED, reason: DIRECT_RETRY_DISABLED_REASON, directRetryDisabled: true });
    }
    return {
      success: false,
      toolName,
      output: {},
      error: error.message || 'Execution failed',
    };
  }
}

export * from './attempt-recovery.tool.js';
export * from './schedule-retry.tool.js';
export * from './send-recovery-message.tool.js';
export * from './escalate-to-human.tool.js';
export * from './log-outcome.tool.js';

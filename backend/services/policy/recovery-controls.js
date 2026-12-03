/**
 * Recovery controls (feature #15): merchant kill switch + retry cooldown.
 *
 * Two layers, both in the backend:
 *  1. Decision time: loadRecoveryControls() reads the persisted state and callers put it on the
 *     Policy Engine context as `recoveryControls`. Rules RULE_MERCHANT_KILL_SWITCH,
 *     RULE_RETRY_COOLDOWN and RULE_RECOVERY_CONTROLS_UNAVAILABLE turn it into a BLOCK.
 *  2. Execution time: enforceAtExecution() runs immediately before a tool executes and re-checks
 *     the state atomically in PostgreSQL. This closes the gap between deciding and acting
 *     (a switch flipped mid-request, or two requests racing for the same payment).
 *
 * Nothing from the client feeds these checks: the state comes only from the database.
 */
import { config } from '../config/index.js';
import { getRecoveryControlState, claimRecoveryAttempt } from '../../db/queries/recovery-controls.queries.js';
import { RULE_IDS, AUTOMATED_RECOVERY_ACTIONS, COOLDOWN_ACTIONS } from './policy.types.js';
import { killSwitchReason, cooldownReason } from './policy.rules.js';

export { AUTOMATED_RECOVERY_ACTIONS, ALWAYS_ALLOWED_ACTIONS, COOLDOWN_ACTIONS } from './policy.types.js';

// Blocks that end once the merchant resumes recovery or the cooldown passes. A reviewer's approval
// is refused (not recorded as a permanent block) when only these apply, so the case can be
// approved again later.
export { killSwitchReason, cooldownReason };

export const DEFERRABLE_BLOCK_RULES = Object.freeze([
  RULE_IDS.MERCHANT_KILL_SWITCH,
  RULE_IDS.RETRY_COOLDOWN,
  RULE_IDS.RECOVERY_CONTROLS_UNAVAILABLE,
]);

export function cooldownMinutes() {
  const minutes = Number(config.guardrails.autoRetryCooldownMinutes);
  return Number.isFinite(minutes) && minutes > 0 ? Math.floor(minutes) : 15;
}

/**
 * Builds the `recoveryControls` value for a Policy Engine context from persisted state.
 * Never throws: if the state cannot be read, it says so and the policy fails closed.
 */
export async function loadRecoveryControls(transactionId) {
  const minutes = cooldownMinutes();
  try {
    const state = transactionId ? await getRecoveryControlState(transactionId) : null;
    if (!state) {
      return { unavailable: true, reason: 'Payment record not found while checking recovery controls.', cooldownMinutes: minutes };
    }
    const last = state.lastRecoveryAttemptAt ? new Date(state.lastRecoveryAttemptAt) : null;
    const nextEligibleAt = last ? new Date(last.getTime() + minutes * 60000) : null;
    const now = new Date(state.dbNow);
    return {
      unavailable: false,
      killSwitch: {
        enabled: state.recoveryPaused,
        since: state.recoveryPausedAt ? new Date(state.recoveryPausedAt).toISOString() : null,
        reason: state.recoveryPausedReason || null,
      },
      cooldown: {
        minutes,
        lastAttemptAt: last ? last.toISOString() : null,
        nextEligibleAt: nextEligibleAt ? nextEligibleAt.toISOString() : null,
        active: Boolean(nextEligibleAt && nextEligibleAt > now),
      },
      checkedAt: now.toISOString(),
    };
  } catch (err) {
    return { unavailable: true, reason: `Recovery controls could not be read: ${err.message}`, cooldownMinutes: minutes };
  }
}

/**
 * If a BLOCK came only from deferrable controls (kill switch / cooldown / unreadable controls),
 * returns the primary such rule; otherwise null.
 */
export function deferrableControlBlock(policyResult) {
  if (!policyResult || policyResult.decision !== 'BLOCK') return null;
  const blocking = policyResult.blockingRules || [];
  if (!blocking.length || !blocking.every((id) => DEFERRABLE_BLOCK_RULES.includes(id))) return null;
  return {
    ruleId: blocking[0],
    reason: policyResult.reason,
    nextEligibleAt: policyResult.nextEligibleAt || null,
  };
}

/**
 * Last check immediately before a tool runs. For a payment attempt this also claims the cooldown
 * slot atomically, so of two concurrent attempts exactly one proceeds.
 *
 * @returns {Promise<{ allowed: true } | { allowed: false, ruleId: string, reason: string, nextEligibleAt?: string|null }>}
 */
export async function enforceAtExecution(toolName, params = {}) {
  if (!AUTOMATED_RECOVERY_ACTIONS.includes(toolName)) return { allowed: true };

  const transactionId = params.transactionId;
  if (!transactionId) {
    return { allowed: false, ruleId: RULE_IDS.RECOVERY_CONTROLS_UNAVAILABLE, reason: `Automated action '${toolName}' needs a payment to check recovery controls against.` };
  }

  try {
    if (COOLDOWN_ACTIONS.includes(toolName)) {
      const minutes = cooldownMinutes();
      const claim = await claimRecoveryAttempt(transactionId, minutes);
      if (claim.claimed) return { allowed: true, attemptAt: claim.attemptAt };
      return explainRefusal(toolName, await loadRecoveryControls(transactionId));
    }

    const controls = await loadRecoveryControls(transactionId);
    if (controls.unavailable || controls.killSwitch?.enabled) return explainRefusal(toolName, controls);
    return { allowed: true };
  } catch (err) {
    return { allowed: false, ruleId: RULE_IDS.RECOVERY_CONTROLS_UNAVAILABLE, reason: `Recovery controls could not be verified: ${err.message}` };
  }
}

/**
 * Read-only kill-switch check: claims nothing (no cooldown slot). Used for an action that is refused
 * anyway, so a paused merchant still sees the pause as the reason. Null when not paused or unreadable.
 */
export async function killSwitchRefusal(toolName, transactionId) {
  if (!transactionId) return null;
  const controls = await loadRecoveryControls(transactionId);
  if (controls.unavailable || !controls.killSwitch?.enabled) return null;
  return { allowed: false, ruleId: RULE_IDS.MERCHANT_KILL_SWITCH, reason: killSwitchReason(toolName, controls.killSwitch) };
}

function explainRefusal(toolName, controls) {
  if (controls.unavailable) {
    return { allowed: false, ruleId: RULE_IDS.RECOVERY_CONTROLS_UNAVAILABLE, reason: controls.reason };
  }
  if (controls.killSwitch?.enabled) {
    return { allowed: false, ruleId: RULE_IDS.MERCHANT_KILL_SWITCH, reason: killSwitchReason(toolName, controls.killSwitch) };
  }
  return {
    allowed: false,
    ruleId: RULE_IDS.RETRY_COOLDOWN,
    reason: cooldownReason(controls.cooldown),
    nextEligibleAt: controls.cooldown?.nextEligibleAt || null,
  };
}

/**
 * RecoverIQ Policy Rules Definition
 * Phase 5 - Step 1: Formal Policy Engine
 *
 * Deterministic business rules representing safety invariants and merchant recovery policy.
 */

import { config } from '../config/index.js';
import {
  POLICY_DECISIONS,
  RULE_IDS,
  SUPPORTED_ACTIONS,
  AUTOMATED_RECOVERY_ACTIONS,
  COOLDOWN_ACTIONS,
} from './policy.types.js';

export function killSwitchReason(action, killSwitch = {}) {
  return `Automated recovery is paused for this merchant (kill switch on${killSwitch.since ? ` since ${killSwitch.since}` : ''}). ` +
    `'${action}' was not run; escalation and audit logging continue.`;
}

export function cooldownReason(cooldown = {}) {
  return `Retry cooldown active: the last payment attempt was at ${cooldown.lastAttemptAt || 'an unknown time'}. ` +
    `A new attempt is allowed after ${cooldown.nextEligibleAt || 'the cooldown ends'} (${cooldown.minutes || 15}-minute cooldown).`;
}

export const POLICY_RULES = [
  // -------------------------------------------------------------
  // 1. BLOCK Rules (Highest Precedence - Safety & State Invariants)
  // -------------------------------------------------------------
  {
    id: RULE_IDS.INVALID_STATE,
    name: 'Invalid Transaction State',
    description: 'Rejects transactions with missing or invalid amounts (<= 0 or NaN).',
    decision: POLICY_DECISIONS.BLOCK,
    evaluate: (ctx) => {
      const amount = ctx.transaction?.amount;
      if (amount === undefined || amount === null || typeof amount !== 'number' || isNaN(amount) || amount <= 0) {
        return {
          triggered: true,
          reason: `Invalid transaction state: amount (${amount}) must be a positive number.`,
        };
      }
      return { triggered: false };
    },
  },
  {
    id: RULE_IDS.TERMINAL_STATE_RECOVERED,
    name: 'Terminal State: Recovered',
    description: 'Blocks automated actions on transactions that are already marked recovered.',
    decision: POLICY_DECISIONS.BLOCK,
    evaluate: (ctx) => {
      if (ctx.transaction?.status === 'recovered') {
        return {
          triggered: true,
          reason: 'Transaction is already successfully recovered. No action permitted.',
        };
      }
      return { triggered: false };
    },
  },
  {
    id: RULE_IDS.TERMINAL_STATE_ABANDONED,
    name: 'Terminal State: Abandoned',
    description: 'Blocks automated actions on transactions marked abandoned.',
    decision: POLICY_DECISIONS.BLOCK,
    evaluate: (ctx) => {
      if (ctx.transaction?.status === 'abandoned') {
        return {
          triggered: true,
          reason: 'Transaction is marked abandoned. Automated execution is blocked.',
        };
      }
      return { triggered: false };
    },
  },
  {
    id: RULE_IDS.FRAUD_BLOCK,
    name: 'Anti-Fraud & High Risk Block',
    description: 'Blocks automated recovery when high-risk fraud indicators are present.',
    decision: POLICY_DECISIONS.BLOCK,
    evaluate: (ctx) => {
      const isFraudFailure = ctx.transaction?.failureReason === 'high_risk_fraud';
      const isFraudFlagged = ctx.metadata?.fraudFlag === true || ctx.transaction?.metadata?.fraudFlag === true;
      const isHighFraudScore = ctx.metadata?.fraudScore !== undefined && ctx.metadata.fraudScore >= config.guardrails.fraudBlockThreshold;

      if (isFraudFailure || isFraudFlagged || isHighFraudScore) {
        return {
          triggered: true,
          reason: 'High risk fraud indicators present. Automated recovery prohibited.',
        };
      }
      return { triggered: false };
    },
  },
  {
    id: RULE_IDS.UNSUPPORTED_ACTION,
    name: 'Unsupported Action Enforcement',
    description: 'Blocks execution if the proposed action is not recognized by the platform.',
    decision: POLICY_DECISIONS.BLOCK,
    evaluate: (ctx) => {
      const action = ctx.proposedAction;
      if (action && !SUPPORTED_ACTIONS.includes(action)) {
        return {
          triggered: true,
          reason: `Unsupported or invalid proposed recovery action: '${action}'.`,
        };
      }
      return { triggered: false };
    },
  },

  // -------------------------------------------------------------
  // 1b. Recovery controls (feature #15). Persisted state loaded by the caller into
  //     ctx.recoveryControls (see recovery-controls.js). Listed after the permanent blocks above,
  //     so a fraud or terminal-state block stays the primary reason when both apply.
  //     Human approval does NOT lift these: a reviewer cannot bypass a paused merchant or a cooldown.
  // -------------------------------------------------------------
  {
    id: RULE_IDS.RECOVERY_CONTROLS_UNAVAILABLE,
    name: 'Recovery Controls Unavailable',
    description: 'Blocks automated actions when the kill switch and cooldown state cannot be verified (fail closed).',
    decision: POLICY_DECISIONS.BLOCK,
    evaluate: (ctx) => {
      const controls = ctx.recoveryControls;
      if (controls?.unavailable && AUTOMATED_RECOVERY_ACTIONS.includes(ctx.proposedAction)) {
        return {
          triggered: true,
          reason: `Recovery controls could not be verified, so automated '${ctx.proposedAction}' is blocked. ${controls.reason || ''}`.trim(),
        };
      }
      return { triggered: false };
    },
  },
  {
    id: RULE_IDS.MERCHANT_KILL_SWITCH,
    name: 'Merchant Recovery Kill Switch',
    description: 'Blocks automated payment attempts, scheduled retries and outbound recovery messages while the merchant has paused recovery.',
    decision: POLICY_DECISIONS.BLOCK,
    evaluate: (ctx) => {
      const killSwitch = ctx.recoveryControls?.killSwitch;
      if (killSwitch?.enabled && AUTOMATED_RECOVERY_ACTIONS.includes(ctx.proposedAction)) {
        return {
          triggered: true,
          reason: killSwitchReason(ctx.proposedAction, killSwitch),
          details: { killSwitchSince: killSwitch.since || null },
        };
      }
      return { triggered: false };
    },
  },
  {
    id: RULE_IDS.RETRY_COOLDOWN,
    name: 'Retry Cooldown',
    description: 'Blocks a new payment attempt on the same transaction within the configured cooldown after the previous attempt.',
    decision: POLICY_DECISIONS.BLOCK,
    evaluate: (ctx) => {
      const cooldown = ctx.recoveryControls?.cooldown;
      if (cooldown?.active && COOLDOWN_ACTIONS.includes(ctx.proposedAction)) {
        return {
          triggered: true,
          reason: cooldownReason(cooldown),
          details: { nextEligibleAt: cooldown.nextEligibleAt, lastAttemptAt: cooldown.lastAttemptAt, cooldownMinutes: cooldown.minutes },
        };
      }
      return { triggered: false };
    },
  },

  // -------------------------------------------------------------
  // 2. REQUIRE_APPROVAL Rules (Merchant Approval Thresholds)
  // -------------------------------------------------------------
  {
    id: RULE_IDS.MAX_AMOUNT_CEILING,
    name: 'Autonomous Amount Ceiling',
    description: 'Requires human merchant review for transactions exceeding the autonomous threshold.',
    decision: POLICY_DECISIONS.REQUIRE_APPROVAL,
    evaluate: (ctx) => {
      const amount = ctx.transaction?.amount || 0;
      const maxAmount = config.guardrails.maxAutoApprovalAmount;
      if (amount > maxAmount) {
        if (ctx.humanApproval === true || ctx.merchantApproved === true) {
          return { triggered: false };
        }
        return {
          triggered: true,
          reason: `Transaction amount (₹${amount.toLocaleString()}) exceeds the ₹${maxAmount.toLocaleString()} autonomous threshold. Requires merchant sign-off.`,
        };
      }
      return { triggered: false };
    },
  },
  {
    id: RULE_IDS.MAX_RETRIES_EXCEEDED,
    name: 'Max Automated Retries Cap',
    description: 'Requires approval if direct recovery is requested after exceeding maximum auto retries.',
    decision: POLICY_DECISIONS.REQUIRE_APPROVAL,
    evaluate: (ctx) => {
      const action = ctx.proposedAction;
      const attemptCount = ctx.transaction?.attemptCount ?? ctx.recoveryContext?.attemptCount ?? 1;
      const maxRetries = config.guardrails.maxAutoRetries;

      if (action === 'attempt_recovery' && attemptCount >= maxRetries) {
        if (ctx.humanApproval === true || ctx.merchantApproved === true) {
          return { triggered: false };
        }
        return {
          triggered: true,
          reason: `Transaction has already had ${attemptCount} failed attempts (Max auto: ${maxRetries}). Merchant approval required.`,
        };
      }
      return { triggered: false };
    },
  },
  {
    id: RULE_IDS.HIGH_VALUE_LOW_CONFIDENCE,
    name: 'High Value with Low ML Likelihood',
    description: 'Requires human review when high value is paired with low ML recovery confidence.',
    decision: POLICY_DECISIONS.REQUIRE_APPROVAL,
    evaluate: (ctx) => {
      const action = ctx.proposedAction;
      const amount = ctx.transaction?.amount || 0;
      const mlScore = ctx.mlPrediction?.probability;
      const highValThreshold = config.guardrails.highValueThreshold;

      if (
        action === 'attempt_recovery' &&
        amount >= highValThreshold &&
        mlScore !== undefined &&
        mlScore !== null &&
        mlScore < 0.60
      ) {
        if (ctx.humanApproval === true || ctx.merchantApproved === true) {
          return { triggered: false };
        }
        return {
          triggered: true,
          reason: `High-value amount (₹${amount.toLocaleString()}) paired with low/moderate ML recovery likelihood (${(mlScore * 100).toFixed(0)}%). Merchant review recommended.`,
        };
      }
      return { triggered: false };
    },
  },
  {
    id: RULE_IDS.CARD_EXPIRED_MISMATCH,
    name: 'Card Expired Direct Retry Mismatch',
    description: 'Requires review if attempting direct retry on an expired card instead of messaging.',
    decision: POLICY_DECISIONS.REQUIRE_APPROVAL,
    evaluate: (ctx) => {
      const failureReason = ctx.transaction?.failureReason;
      const action = ctx.proposedAction;

      if (failureReason === 'card_expired' && action === 'attempt_recovery') {
        if (ctx.humanApproval === true || ctx.merchantApproved === true) {
          return { triggered: false };
        }
        return {
          triggered: true,
          reason: 'Attempting direct retry on an expired card will fail at the gateway. Recommend sending recovery message instead.',
        };
      }
      return { triggered: false };
    },
  },

  // -------------------------------------------------------------
  // 3. ALLOW Rules (Policy Clear)
  // -------------------------------------------------------------
  {
    id: RULE_IDS.POLICY_CLEAR,
    name: 'Policy Clearance Approval',
    description: 'Approves autonomous action when all safety and invariant checks pass cleanly.',
    decision: POLICY_DECISIONS.ALLOW,
    evaluate: (ctx) => {
      const action = ctx.proposedAction || 'unknown_action';
      return {
        triggered: true,
        reason: `Action '${action}' approved by automated policy engine.`,
      };
    },
  },
];

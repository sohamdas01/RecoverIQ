/**
 * Merchant configuration API (feature #15).
 *
 * GET  /api/merchant/config              any signed-in merchant user: the kill switch status and the
 *                                        guardrail thresholds the Policy Engine applies.
 * POST /api/merchant/config/kill-switch  merchant admins only: { enabled: boolean, reason?: string }.
 *
 * Both act only on the caller's own merchant (from the authenticated session). A merchant id in the
 * request is ignored, so one merchant can never read or change another merchant's switch. The
 * guardrail thresholds are read-only here; clients cannot override them.
 */
import { config } from '../../services/config/index.js';
import { getMerchantRecoverySettings, setMerchantRecoveryPaused } from '../../db/queries/recovery-controls.queries.js';
import { AUTOMATED_RECOVERY_ACTIONS, ALWAYS_ALLOWED_ACTIONS, COOLDOWN_ACTIONS } from '../../services/policy/policy.types.js';
import { cooldownMinutes } from '../../services/policy/recovery-controls.js';
import { logger } from '../../services/logger/index.js';

const configLogger = logger.withComponent('merchant_config');
const MAX_REASON_LENGTH = 500;

function toPublicConfig(settings) {
  return {
    merchant: { id: settings.merchantId, name: settings.merchantName },
    recovery: {
      killSwitch: {
        enabled: settings.recoveryPaused,
        changedAt: settings.recoveryPausedAt,
        changedBy: settings.recoveryPausedBy,
        reason: settings.recoveryPausedReason,
        blocksActions: AUTOMATED_RECOVERY_ACTIONS,
        stillAllowedActions: ALWAYS_ALLOWED_ACTIONS,
      },
      cooldown: {
        minutes: cooldownMinutes(),
        appliesToActions: COOLDOWN_ACTIONS,
      },
    },
    guardrails: {
      maxAutoRetries: config.guardrails.maxAutoRetries,
      autoRetryCooldownMinutes: cooldownMinutes(),
      maxAutoApprovalAmount: config.guardrails.maxAutoApprovalAmount,
      highValueThreshold: config.guardrails.highValueThreshold,
      maxRecoveryMessagesPerDay: config.guardrails.maxRecoveryMessagesPerDay,
      fraudBlockThreshold: config.guardrails.fraudBlockThreshold,
    },
  };
}

export async function getMerchantConfig(req, res, next) {
  try {
    const settings = await getMerchantRecoverySettings(req.merchant.merchantId);
    if (!settings) return res.status(404).json({ success: false, message: 'Merchant not found' });
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, data: toPublicConfig(settings) });
  } catch (error) {
    next(error);
  }
}

export async function setKillSwitch(req, res, next) {
  try {
    const { enabled, reason } = req.body || {};
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ success: false, message: '`enabled` must be true or false.' });
    }
    if (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.length > MAX_REASON_LENGTH)) {
      return res.status(400).json({ success: false, message: `\`reason\` must be text of at most ${MAX_REASON_LENGTH} characters.` });
    }

    const { merchantId, userId } = req.merchant;
    const settings = await setMerchantRecoveryPaused(merchantId, {
      paused: enabled,
      changedBy: userId,
      reason: reason ? reason.trim() || null : null,
    });
    if (!settings) return res.status(404).json({ success: false, message: 'Merchant not found' });

    // Structured audit record of who changed the switch and when.
    configLogger.info('merchant_kill_switch_changed', {
      event: 'merchant_kill_switch_changed',
      merchantId,
      changedBy: userId,
      enabled,
      reason: settings.recoveryPausedReason,
    });

    return res.status(200).json({ success: true, data: toPublicConfig(settings) });
  } catch (error) {
    next(error);
  }
}

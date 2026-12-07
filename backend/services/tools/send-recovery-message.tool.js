import { checkRateLimit, acquireLock, releaseLock } from '../../redis/redis.client.js';
import { AuthService } from '../auth/auth.service.js';
import { createRecoveryLink } from '../../db/queries/recovery-links.queries.js';
import { createMessage, updateMessageDelivery, findActiveRecoveryEmail } from '../../db/queries/messages.queries.js';
import { getTransactionById } from '../../db/queries/transactions.queries.js';
import { getMerchantById } from '../../db/queries/merchants.queries.js';
import { config } from '../config/index.js';
import { BrevoEmailError, isBrevoEmailConfigured, sendTransactionalEmail } from '../messaging/brevo-email.service.js';
import { buildRecoveryEmail } from '../messaging/recovery-email.template.js';

// Email is the only channel that can actually be delivered. SMS and WhatsApp have no provider, so
// they are refused rather than recorded as if something had been sent.
export const SUPPORTED_DELIVERY_CHANNELS = Object.freeze(['email']);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REJECTED_CODES = new Set(['INVALID_CREDENTIALS', 'PROVIDER_REJECTED', 'PROVIDER_RATE_LIMITED']);
const emailClaimKey = (transactionId) => `email:recovery:${transactionId}`;

/** What is safe to keep and show about a delivery: status and codes only, never provider text. */
const publicDelivery = (d = {}) => ({
  provider: d.provider || 'brevo',
  status: d.status || 'unknown',
  ...(d.providerMessageId ? { providerMessageId: d.providerMessageId } : {}),
  ...(d.reason ? { reason: d.reason } : {}),
  ...(d.acceptedAt ? { acceptedAt: d.acceptedAt } : {}),
  ...(d.failedAt ? { failedAt: d.failedAt } : {}),
});

/** Whether this payment's customer is emailed, or why not. */
function emailPlan(transaction, customer) {
  const recipient = String(customer?.email || '').trim().toLowerCase();
  if (config.brevo.emailEnabled !== true) {
    return { send: false, delivery: { provider: 'brevo', status: 'not_configured', reason: 'EMAIL_DELIVERY_DISABLED' } };
  }
  if (!isBrevoEmailConfigured()) return { send: false, delivery: { provider: 'brevo', status: 'not_configured', reason: 'NOT_CONFIGURED' } };
  if (!EMAIL_PATTERN.test(recipient)) return { send: false, delivery: { provider: 'brevo', status: 'skipped', reason: 'NO_VALID_RECIPIENT' } };
  // Simulated payments carry made-up customer addresses (some at real domains): only listed
  // recipients are emailed.
  if (transaction.metadata?.simulated === true && !config.brevo.simulationAllowedRecipients.includes(recipient)) {
    return { send: false, delivery: { provider: 'brevo', status: 'skipped', reason: 'SIMULATED_RECIPIENT_NOT_ALLOWED' } };
  }
  return { send: true };
}

/**
 * A repeated execution for a payment that already has a recovery email in flight or accepted:
 * returns that link and sends nothing.
 */
async function existingEmailResult(transactionId) {
  const existing = await findActiveRecoveryEmail(transactionId);
  if (!existing) {
    return {
      sent: false,
      linkCreated: false,
      deduplicated: true,
      errorCode: 'EMAIL_ALREADY_IN_PROGRESS',
      error: 'A recovery email for this payment is already being sent; no second email was sent.',
    };
  }
  const delivery = publicDelivery(existing.details?.delivery);
  return {
    sent: delivery.status === 'accepted',
    linkCreated: true,
    deduplicated: true,
    messageId: existing.message_id,
    linkToken: existing.token,
    recoveryUrl: existing.details?.recoveryUrl,
    channel: existing.channel,
    delivery,
  };
}

export async function executeSendRecoveryMessage(params) {
  const channel = params.channel || 'email';
  if (!SUPPORTED_DELIVERY_CHANNELS.includes(channel)) {
    return {
      sent: false,
      linkCreated: false,
      errorCode: 'UNSUPPORTED_CHANNEL',
      error: `Channel '${String(channel).slice(0, 40)}' is not supported: recovery links can only be sent by email.`,
    };
  }

  const txData = await getTransactionById(params.transactionId);
  if (!txData) {
    return {
      sent: false,
      linkCreated: false,
      error: `Transaction ${params.transactionId} not found`,
    };
  }

  const { transaction, customer } = txData;
  const plan = emailPlan(transaction, customer);

  // At most one recovery email per payment while its link is usable. The claim is taken before
  // anything is created, so a retried, replayed or concurrent execution cannot send a second email.
  let claimed = false;
  if (plan.send) {
    claimed = await acquireLock(emailClaimKey(transaction.id), config.recoveryLinkExpiryHours * 3600);
    if (!claimed) {
      const duplicate = await existingEmailResult(transaction.id);
      console.log(`[Tool: send_recovery_message] Duplicate execution for transaction ${transaction.id}: no second email sent`);
      return duplicate;
    }
  }

  let handedToProvider = false;
  try {
    const rateLimitKey = `rate:msg:${transaction.id}`;
    const allowed = await checkRateLimit(rateLimitKey, config.guardrails.maxRecoveryMessagesPerDay, 86400);
    if (!allowed) {
      if (claimed) await releaseLock(emailClaimKey(transaction.id));
      return {
        sent: false,
        linkCreated: false,
        error: `Rate limit exceeded: Recovery message already sent for transaction ${transaction.id}`,
      };
    }

    // 1. Generate secure signed token
    const { token, expiresAt } = AuthService.generateRecoveryToken({
      transactionId: transaction.id,
      amount: parseFloat(transaction.amount),
      currency: transaction.currency,
      email: customer.email,
    });

    // 2. Persist recovery link in DB
    const link = await createRecoveryLink({
      transactionId: transaction.id,
      token,
      expiresAt,
    });

    const recoveryUrl = `${config.frontendUrl}/recover/${token}`;

    // 3. Record the message (with its delivery state) before anything is handed to the provider
    let delivery = plan.send ? { provider: 'brevo', status: 'sending' } : plan.delivery;
    const messageRecord = await createMessage({
      transactionId: transaction.id,
      eventTaken: 'recovery_link_sent',
      channel,
      details: {
        action: 'send_recovery_message',
        recipient: customer.email,
        recoveryUrl,
        recoveryLinkId: link?.id || null,
        expiresAt: expiresAt.toISOString(),
        templateId: params.templateId || 'card_expired_recovery_v1',
        customMessage: params.customMessage,
        delivery,
      },
    });

    // 4. Email the link
    if (plan.send) {
      const merchant = transaction.merchantId ? await getMerchantById(transaction.merchantId) : null;
      const email = buildRecoveryEmail({
        merchantName: merchant?.name,
        customerName: customer.name,
        amount: transaction.amount,
        currency: transaction.currency,
        recoveryUrl,
        expiresAt,
        validForHours: config.recoveryLinkExpiryHours,
      });

      let definitelyNotSent = true;
      try {
        handedToProvider = true;
        const { providerMessageId } = await sendTransactionalEmail({
          to: { email: customer.email, name: customer.name },
          ...email,
          tags: ['recovery-link'],
        });
        delivery = { provider: 'brevo', status: 'accepted', providerMessageId, acceptedAt: new Date().toISOString() };
      } catch (err) {
        const reason = err instanceof BrevoEmailError ? err.code : 'PROVIDER_ERROR';
        definitelyNotSent = err instanceof BrevoEmailError ? err.definitelyNotSent : false;
        delivery = {
          provider: 'brevo',
          status: !definitelyNotSent ? 'unconfirmed' : REJECTED_CODES.has(reason) ? 'rejected' : 'failed',
          reason,
          failedAt: new Date().toISOString(),
        };
      }

      await updateMessageDelivery(messageRecord.id, delivery);
      // Nothing reached the customer: a later execution may try again. An unconfirmed email keeps
      // the claim, because the provider may still deliver it.
      if (delivery.status !== 'accepted' && definitelyNotSent) await releaseLock(emailClaimKey(transaction.id));
    }

    // Identifiers and outcome only: the URL carries the bearer token that opens the payment page, and the
    // email is personal data; neither belongs in logs.
    console.log(`[Tool: send_recovery_message] Recovery link created (transaction ${transaction.id}, link ${link?.id || 'unknown'}, message ${messageRecord.id}, channel ${channel}, expires ${expiresAt.toISOString()}, email ${delivery.status}${delivery.reason ? ` ${delivery.reason}` : ''})`);

    return {
      // `sent` is true only when the email provider accepted the email.
      sent: delivery.status === 'accepted',
      linkCreated: true,
      messageId: messageRecord.id,
      linkToken: token,
      recoveryUrl,
      channel,
      delivery: publicDelivery(delivery),
    };
  } catch (err) {
    // Failed before anything reached the provider: free the claim so the payment can be retried.
    if (claimed && !handedToProvider) await releaseLock(emailClaimKey(transaction.id)).catch(() => {});
    throw err;
  }
}

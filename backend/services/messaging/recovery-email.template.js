/**
 * The recovery-link email: a short transactional message in HTML and plain text. Every value that
 * comes from data (merchant and customer names) is HTML-escaped.
 */

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

export function formatEmailAmount(amount, currency) {
  const value = Number(amount);
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 2 }).format(value);
  } catch {
    return `${currency} ${value.toFixed(2)}`;
  }
}

export function formatEmailExpiry(expiresAt) {
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata',
  }).format(new Date(expiresAt)) + ' IST';
}

/**
 * @returns {{ subject: string, htmlContent: string, textContent: string }}
 */
export function buildRecoveryEmail({ merchantName, customerName, amount, currency, recoveryUrl, expiresAt, validForHours }) {
  const merchant = merchantName || 'the merchant';
  const greetingName = customerName || 'there';
  const amountText = formatEmailAmount(amount, currency);
  const expiryText = formatEmailExpiry(expiresAt);
  const validity = validForHours ? ` (valid for ${validForHours} hours)` : '';

  const subject = `Complete your ${amountText} payment to ${merchant}`.replace(/[\r\n]+/g, ' ');

  const textContent = [
    `Hi ${greetingName},`,
    '',
    `Your payment of ${amountText} to ${merchant} did not go through.`,
    'You can complete it securely here:',
    '',
    recoveryUrl,
    '',
    `This link expires on ${expiryText}${validity} and can be used only once.`,
    '',
    'If you did not make this purchase, you can ignore this email.',
    '',
    `${merchant}`,
  ].join('\n');

  const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#18181b;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:24px 0;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:8px;padding:32px;">
        <tr><td>
          <p style="margin:0 0 16px;font-size:16px;">Hi ${escapeHtml(greetingName)},</p>
          <p style="margin:0 0 16px;font-size:16px;line-height:1.5;">Your payment of <strong>${escapeHtml(amountText)}</strong> to <strong>${escapeHtml(merchant)}</strong> did not go through. You can complete it securely using the button below.</p>
          <p style="margin:24px 0;text-align:center;">
            <a href="${escapeHtml(recoveryUrl)}" style="display:inline-block;background:#18181b;color:#ffffff;text-decoration:none;font-size:16px;font-weight:bold;padding:12px 24px;border-radius:6px;">Complete payment</a>
          </p>
          <p style="margin:0 0 16px;font-size:14px;line-height:1.5;color:#52525b;">This link expires on ${escapeHtml(expiryText)}${escapeHtml(validity)} and can be used only once.</p>
          <p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#71717a;">If the button does not work, copy this address into your browser:<br><a href="${escapeHtml(recoveryUrl)}" style="color:#52525b;word-break:break-all;">${escapeHtml(recoveryUrl)}</a></p>
          <p style="margin:0;font-size:13px;color:#71717a;">If you did not make this purchase, you can ignore this email.</p>
        </td></tr>
      </table>
      <p style="margin:16px 0 0;font-size:12px;color:#a1a1aa;">${escapeHtml(merchant)}</p>
    </td></tr>
  </table>
</body>
</html>`;

  return { subject, htmlContent, textContent };
}

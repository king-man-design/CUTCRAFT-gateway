/**
 * Parses incoming Android notification text from FamApp (FamPay) or UPI apps.
 * Returns { isCredit, amount, sender, utr } or null if not a valid credit notification.
 */
export function parseFamNotification({ title = '', text = '' }) {
  const combined = `${title} ${text}`.replace(/\s+/g, ' ').trim();
  if (!combined) return null;

  const lower = combined.toLowerCase();
  const debitKeywords = ['you sent', 'paid to', 'debited', 'failed', 'declined', 'requested', 'requesting'];
  if (debitKeywords.some((kw) => lower.includes(kw))) return null;

  const creditKeywords = ['received', 'credited', 'sent you', 'paid you', 'added to', 'got ₹', 'got rs'];
  if (!creditKeywords.some((kw) => lower.includes(kw))) return null;

  const amountMatch = combined.match(
    /(?:₹|rs\.?|inr)\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?![\d,.])/i
  );
  if (!amountMatch) return null;

  const amount = Number(amountMatch[1].replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return null;

  // Do not absorb the "Transaction ID" label into the sender's name.
  const senderMatch = combined.match(
    /from\s+([A-Za-z0-9 ._-]{2,40}?)(?=\s+(?:on|via|for|utr|ref|transaction\s*id)\b|[.!]|$)/i
  );
  const sender = senderMatch ? senderMatch[1].trim() : null;

  // FamApp uses "Transaction ID" for its unique payment reference.
  const utrMatch = combined.match(
    /(?:transaction\s*id|transaction\s*#|utr|ref(?:\s*no\.?)?)[:\s#-]*([A-Za-z0-9]{8,32})/i
  );
  const utr = utrMatch ? utrMatch[1].trim() : null;

  return { isCredit: true, amount: Math.round(amount * 100) / 100, sender, utr, raw: combined };
}

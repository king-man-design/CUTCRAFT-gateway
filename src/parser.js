/**
 * Parses a FamApp payment email notification.
 *
 * The subject is the trusted classification signal. Do not classify from the
 * raw MIME source: it contains transport headers such as "Received", which
 * can make a debit email look like a credit notification.
 */
export function parseFamNotification({ title = '', text = '' }) {
  const subject = String(title).replace(/\\s+/g, ' ').trim();
  const body = String(text).replace(/\\s+/g, ' ').trim();
  if (!subject) return null;

  const lowerSubject = subject.toLowerCase();
  const debitKeywords = ['you sent', 'paid to', 'debited', 'payment of', 'payment to', 'failed', 'declined'];
  if (debitKeywords.some((kw) => lowerSubject.includes(kw))) return null;

  const creditKeywords = ['you received', 'received', 'credited', 'sent you', 'paid you', 'added to', 'got ₹', 'got rs'];
  if (!creditKeywords.some((kw) => lowerSubject.includes(kw))) return null;

  const combined = `${subject} ${body}`;
  const amountMatch = combined.match(
    /(?:₹|rs\\.?|inr)\\s*((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,2})?)(?![\\d,.])/i
  );
  if (!amountMatch) return null;

  const amount = Number(amountMatch[1].replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const senderMatch = combined.match(
    /from\\s+([A-Za-z0-9 ._-]{2,40}?)(?=\\s+(?:on|via|for|utr|ref|transaction\\s*id)\\b|[.!]|$)/i
  );
  const sender = senderMatch ? senderMatch[1].trim() : null;

  const utrMatch = combined.match(
    /(?:transaction\\s*id|transaction\\s*#|utr|ref(?:\\s*no\\.?)?)[:\\s#-]*([A-Za-z0-9]{8,32})/i
  );
  const utr = utrMatch ? utrMatch[1].trim() : null;

  return { isCredit: true, amount: Math.round(amount * 100) / 100, sender, utr, raw: combined };
}

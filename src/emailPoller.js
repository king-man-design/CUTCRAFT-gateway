import crypto from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { parseFamNotification } from './parser.js';
import {
  expireOldOrders,
  isEmailProcessed,
  markEmailProcessed,
  processEmailTransaction,
} from './store.js';

const FOLDERS_TO_CHECK = ['[Gmail]/Spam', 'INBOX'];
const EMAIL_POLL_SECONDS =
  process.env.EMAIL_POLL_SECONDS === undefined || process.env.EMAIL_POLL_SECONDS.trim() === ''
    ? 10
    : Number(process.env.EMAIL_POLL_SECONDS);
if (!Number.isFinite(EMAIL_POLL_SECONDS) || EMAIL_POLL_SECONDS <= 0) {
  throw new Error('EMAIL_POLL_SECONDS must be a positive number');
}
const ALLOWED_SENDERS = (process.env.GMAIL_ALLOWED_SENDERS || '')
  .split(',')
  .map((sender) => sender.trim().toLowerCase())
  .filter(Boolean);

function isAllowedSender(address = '') {
  const normalized = address.trim().toLowerCase();
  return ALLOWED_SENDERS.some((allowed) =>
    allowed.startsWith('@') ? normalized.endsWith(allowed) : normalized === allowed
  );
}

function stripHtml(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#8377;|&rupee;/gi, '₹')
    .replace(/\s+/g, ' ')
    .trim();
}

function messageReceivedAt(msg) {
  const date = new Date(msg.internalDate || msg.envelope?.date || Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

export async function pollGmailOnce({
  user,
  pass,
  expiryMinutes = 15,
  createClient = (options) => new ImapFlow(options),
}) {
  const client = createClient({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
  });

  await client.connect();
  let matchedCount = 0;

  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    for (const folder of FOLDERS_TO_CHECK) {
      let lock;
      try {
        lock = await client.getMailboxLock(folder);
      } catch {
        continue;
      }

      try {
        const uids = (await client.search({ since })) || [];
        const recentUids = uids.slice(-20);
        for await (const msg of client.fetch(recentUids, {
          envelope: true,
          source: true,
          internalDate: true,
        })) {
          const msgId = msg.envelope?.messageId || `${folder}:${msg.uid}`;
          const subject = msg.envelope?.subject || '';
          const sender = msg.envelope?.from?.[0]?.address || '';
          if (!isAllowedSender(sender)) continue;
          if (await isEmailProcessed(msgId)) continue;

          const rawSource = msg.source ? msg.source.toString('utf8') : '';
          const cleanText = stripHtml(rawSource).slice(0, 3000);
          await expireOldOrders();
          const parsed = parseFamNotification({ title: subject, text: cleanText });
          if (!parsed) {
            await markEmailProcessed(msgId);
            continue;
          }

          const txId = `TX_${crypto.createHash('sha256').update(msgId).digest('hex').toUpperCase()}`;
          const transaction = {
            txId,
            amount: parsed.amount,
            sender: parsed.sender,
            utr: parsed.utr,
            source: `email:${folder}`,
            emailSender: sender,
            raw: `${subject} | ${parsed.raw.slice(0, 1000)}`,
            // Use Gmail's received timestamp, not the time the poller processed the message.
            receivedAt: messageReceivedAt(msg),
            matchedOrderId: null,
          };
          const references = [...new Set(transaction.raw.toUpperCase().match(/FAM_[A-F0-9]{8}/g) || [])];
          const result = await processEmailTransaction(
            transaction,
            references.length === 1 ? references[0] : null
          );
          if (result.matchedOrderId) matchedCount++;
          await markEmailProcessed(msgId);
        }
      } finally {
        lock.release();
      }
    }
  } finally {
    await client.logout().catch(() => {});
  }

  return { matchedCount };
}

export function startEmailPoller({ expiryMinutes = 15 } = {}) {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) {
    console.log('Email poller disabled (GMAIL_USER / GMAIL_APP_PASSWORD not set)');
    return;
  }
  if (ALLOWED_SENDERS.length === 0) {
    console.log('Email poller disabled (GMAIL_ALLOWED_SENDERS is required)');
    return;
  }

  console.log(`Email poller enabled for ${user} (checking configured senders every ${EMAIL_POLL_SECONDS}s)`);
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await pollGmailOnce({ user, pass, expiryMinutes });
    } catch (err) {
      console.error('Email poller error:', err.message);
    } finally {
      running = false;
    }
  };
  run();
  setInterval(run, EMAIL_POLL_SECONDS * 1000);
}

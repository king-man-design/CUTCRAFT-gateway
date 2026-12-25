import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.resolve('data/db.json');

const DEFAULT_DB = {
  orders: [],
  transactions: [],
  processedEmailIds: [],
};

function ensureDb() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  if (!fs.existsSync(DB_PATH)) {
    writeDb(DEFAULT_DB);
  }
}

function validateDb(db) {
  if (
    !db ||
    typeof db !== 'object' ||
    !Array.isArray(db.orders) ||
    !Array.isArray(db.transactions)
  ) {
    throw new Error('Database has an invalid structure');
  }
  if (!Array.isArray(db.processedEmailIds)) db.processedEmailIds = [];
  return db;
}

export function readDb() {
  ensureDb();
  let raw;
  try {
    raw = fs.readFileSync(DB_PATH, 'utf8');
  } catch (error) {
    throw new Error(`Unable to read database: ${error.message}`, { cause: error });
  }

  try {
    return validateDb(JSON.parse(raw));
  } catch (error) {
    throw new Error(`Database is damaged or invalid: ${error.message}`, { cause: error });
  }
}

export function writeDb(db) {
  validateDb(db);
  const directory = path.dirname(DB_PATH);
  fs.mkdirSync(directory, { recursive: true });
  const tempPath = path.join(
    directory,
    `.${path.basename(DB_PATH)}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`
  );

  let file;
  try {
    file = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(file, JSON.stringify(db, null, 2));
    fs.fsyncSync(file);
    fs.closeSync(file);
    file = undefined;
    fs.renameSync(tempPath, DB_PATH);
  } catch (error) {
    if (file !== undefined) fs.closeSync(file);
    try {
      fs.unlinkSync(tempPath);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        throw new Error(`Database write failed and temporary file cleanup failed: ${cleanupError.message}`, {
          cause: error,
        });
      }
    }
    throw new Error(`Unable to write database: ${error.message}`, { cause: error });
  }
}

export function expireOldOrders(db, expiryMinutes = 5) {
  const now = Date.now();
  const cutoff = expiryMinutes * 60 * 1000;
  let changed = false;

  for (const order of db.orders) {
    if (order.status === 'PENDING' && now - new Date(order.createdAt).getTime() > cutoff) {
      order.status = 'EXPIRED';
      changed = true;
    }
  }
  return changed;
}

function amountToPaise(amount) {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const scaled = amount * 100;
  const paise = Math.round(scaled);
  return Number.isSafeInteger(paise) && Math.abs(scaled - paise) <= 1e-7 ? paise : null;
}

function setPaid(order, transaction, latePayment) {
  order.latePayment = latePayment;
  order.status = 'PAID';
  order.paidAt = transaction.receivedAt;
  order.transactionId = transaction.txId;
  transaction.matchedOrderId = order.orderId;
}

/**
 * Matches a verified Gmail notification only when its reference identifies one order,
 * or exactly one eligible order has the received amount.
 */
export function matchOrderForTransaction(db, transaction) {
  const amountPaise = amountToPaise(transaction.amount);
  if (amountPaise === null) {
    transaction.matchReason = 'invalid_amount';
    return null;
  }

  const utr = typeof transaction.utr === 'string' ? transaction.utr.trim().toUpperCase() : '';
  if (
    utr &&
    db.transactions.some(
      (existing) => typeof existing.utr === 'string' && existing.utr.trim().toUpperCase() === utr
    )
  ) {
    transaction.matchReason = 'duplicate_transaction';
    return null;
  }

  const rawUpper = (transaction.raw || '').toUpperCase();
  const idMatch = rawUpper.match(/FAM_[A-F0-9]{8}/);
  if (idMatch) {
    const directOrder = db.orders.find(
      (order) =>
        order.orderId === idMatch[0] &&
        (order.status === 'PENDING' || order.status === 'EXPIRED') &&
        amountToPaise(order.amount) === amountPaise
    );
    if (directOrder) {
      setPaid(directOrder, transaction, directOrder.status === 'EXPIRED');
      return directOrder;
    }
    transaction.matchReason = 'order_reference_mismatch';
    return null;
  }

  const pending = db.orders.filter(
    (order) => order.status === 'PENDING' && amountToPaise(order.amount) === amountPaise
  );
  if (pending.length > 1) {
    transaction.matchReason = 'ambiguous_pending_orders';
    return null;
  }
  if (pending.length === 1) {
    setPaid(pending[0], transaction, false);
    return pending[0];
  }

  const lateCutoff = Date.now() - 30 * 60 * 1000;
  const expired = db.orders.filter(
    (order) =>
      order.status === 'EXPIRED' &&
      amountToPaise(order.amount) === amountPaise &&
      new Date(order.createdAt).getTime() >= lateCutoff
  );
  if (expired.length > 1) {
    transaction.matchReason = 'ambiguous_expired_orders';
    return null;
  }
  if (expired.length === 1) {
    setPaid(expired[0], transaction, true);
    return expired[0];
  }

  transaction.matchReason = 'no_matching_order';
  return null;
}

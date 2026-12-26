import 'dotenv/config';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import cors from 'cors';
import express from 'express';
import {
  assertSupabaseConfig,
  createOrder as persistOrder,
  expireOldOrders,
  getOrder,
  listOrders,
  listPendingOrders,
  listTransactions,
  updateOrder,
} from './store.js';
import { startEmailPoller } from './emailPoller.js';

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.API_KEY || '';
const UPI_ID = process.env.UPI_ID || 'yourname@fam';
const MERCHANT_NAME = process.env.MERCHANT_NAME || 'CUTCRAFT';

function positiveNumberFromEnv(name, defaultValue) {
  const configured = process.env[name];
  if (configured === undefined || configured.trim() === '') return defaultValue;
  const value = Number(configured);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return value;
}

const ORDER_EXPIRY_MINUTES = positiveNumberFromEnv('ORDER_EXPIRY_MINUTES', 10);
const MAX_ORDER_AMOUNT = positiveNumberFromEnv('MAX_ORDER_AMOUNT', 100000);
const PUBLIC_ORDER_LIMIT = 10;
const PUBLIC_ORDER_WINDOW_MS = 15 * 60 * 1000;
const publicOrderAttempts = new Map();
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
);

if (API_KEY.length < 32) {
  throw new Error('API_KEY must be configured with at least 32 characters');
}
assertSupabaseConfig();

app.set('trust proxy', 1);
app.use(
  cors({
    origin(origin, callback) {
      callback(null, !origin || ALLOWED_ORIGINS.has(origin));
    },
  })
);
app.use(express.json({ limit: '32kb' }));

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function requireApiKey(req, res, next) {
  const provided = req.get('x-api-key') || '';
  const providedHash = crypto.createHash('sha256').update(provided).digest();
  const expectedHash = crypto.createHash('sha256').update(API_KEY).digest();
  if (!crypto.timingSafeEqual(providedHash, expectedHash) || !provided) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing x-api-key' });
  }
  return next();
}

function limitPublicOrderCreation(req, res, next) {
  const now = Date.now();
  let entry = publicOrderAttempts.get(req.ip);
  if (!entry || now - entry.startedAt >= PUBLIC_ORDER_WINDOW_MS) {
    entry = { startedAt: now, count: 0 };
  }
  if (entry.count >= PUBLIC_ORDER_LIMIT) {
    return res.status(429).json({ ok: false, error: 'Too many order requests; try again later' });
  }
  entry.count++;
  publicOrderAttempts.set(req.ip, entry);

  if (publicOrderAttempts.size > 10000) {
    for (const [ip, attempt] of publicOrderAttempts) {
      if (now - attempt.startedAt >= PUBLIC_ORDER_WINDOW_MS) publicOrderAttempts.delete(ip);
    }
  }
  return next();
}

function requireOrderToken(req, order) {
  const provided = req.get('x-order-token') || '';
  const storedHash = order.orderTokenHash;
  if (!storedHash || typeof storedHash !== 'string') return false;

  const providedHash = crypto.createHash('sha256').update(provided).digest();
  let expectedHash;
  try {
    expectedHash = Buffer.from(storedHash, 'hex');
  } catch {
    return false;
  }
  return (
    provided.length > 0 &&
    expectedHash.length === providedHash.length &&
    crypto.timingSafeEqual(providedHash, expectedHash)
  );
}

function publicOrder(order) {
  const { orderTokenHash: _orderTokenHash, ...safeOrder } = order;
  return safeOrder;
}

function paymentLink(order) {
  const upiParams = new URLSearchParams({
    pa: UPI_ID,
    pn: MERCHANT_NAME,
    am: order.amount.toFixed(2),
    cu: 'INR',
    tn: order.note || order.orderId,
  });
  return `upi://pay?${upiParams.toString()}`;
}

function validateAmount(value) {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    (typeof value === 'string' && !/^\d+(?:\.\d{1,2})?$/.test(value))
  ) {
    return null;
  }
  const amount = Number(value);
  const paise = Math.round(amount * 100);
  if (
    !Number.isFinite(amount) ||
    !Number.isSafeInteger(paise) ||
    paise <= 0 ||
    Math.abs(amount * 100 - paise) > 1e-7 ||
    amount > MAX_ORDER_AMOUNT
  ) {
    return null;
  }
  return paise / 100;
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'cutcraft-payment-gateway', time: new Date().toISOString() });
});

const createOrderHandler = asyncRoute(async (req, res) => {
  const { amount, note = '', metadata = {}, deviceId = null } = req.body || {};
  const baseAmount = validateAmount(amount);
  if (baseAmount === null) {
    return res.status(400).json({
      ok: false,
      error: `Amount must be positive, use at most two decimal places, and not exceed ${MAX_ORDER_AMOUNT}`,
    });
  }
  if (typeof note !== 'string' || note.length > 200) {
    return res.status(400).json({ ok: false, error: 'note must be a string of at most 200 characters' });
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return res.status(400).json({ ok: false, error: 'metadata must be an object' });
  }
  if (deviceId !== null && (typeof deviceId !== 'string' || deviceId.length > 128)) {
    return res.status(400).json({ ok: false, error: 'deviceId must be a string of at most 128 characters' });
  }
  if (typeof uniquePaise !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'uniquePaise must be a boolean' });
  }

  await expireOldOrders();
  const pendingOrders = await listPendingOrders();

  if (deviceId) {
    for (const order of pendingOrders) {
      if (order.deviceId === deviceId) {
        await updateOrder(order.orderId, { status: 'EXPIRED' }, ['PENDING']);
      }
    }
  }

  let finalAmount = baseAmount;
  // Enforce unique paise server-side. Client-supplied flags must never disable
  // the unique amount required for safe email-to-order reconciliation.
  const recentAmounts = new Set(pendingOrders.map((order) => Math.round(order.amount * 100)));
  let foundUniqueAmount = false;
  for (let paise = 0; paise <= 99; paise++) {
    const candidatePaise = Math.round(baseAmount * 100) + paise;
    if (candidatePaise / 100 <= MAX_ORDER_AMOUNT && !recentAmounts.has(candidatePaise)) {
      finalAmount = candidatePaise / 100;
      foundUniqueAmount = true;
      break;
    }
  }
  if (!foundUniqueAmount) {
    return res.status(409).json({ ok: false, error: 'No unique amount is available within MAX_ORDER_AMOUNT' });
  }

  let orderId;
  do {
    orderId = `FAM_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  } while (await getOrder(orderId));
  const orderToken = crypto.randomBytes(32).toString('base64url');
  const createdAtMs = Date.now();
  const expiresAt = new Date(createdAtMs + ORDER_EXPIRY_MINUTES * 60 * 1000).toISOString();
  const order = {
    orderId,
    sessionId: orderId,
    orderTokenHash: crypto.createHash('sha256').update(orderToken).digest('hex'),
    deviceId,
    baseAmount,
    amount: finalAmount,
    note: note ? `${orderId} ${note}` : orderId,
    metadata,
    status: 'PENDING',
    latePayment: false,
    createdAt: new Date(createdAtMs).toISOString(),
    expiresAt,
    paidAt: null,
    transactionId: null,
    cancelledAt: null,
  };

  const savedOrder = await persistOrder(order);
  const responseOrder = { ...savedOrder, upiLink: paymentLink(savedOrder) };

  return res.status(201).json({ ok: true, order: publicOrder(responseOrder), orderToken });
});

app.post('/api/orders', requireApiKey, createOrderHandler);
app.post('/api/public/orders', limitPublicOrderCreation, createOrderHandler);

app.get('/api/orders/:orderId', asyncRoute(async (req, res) => {
  await expireOldOrders();
  const order = await getOrder(req.params.orderId);
  if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });
  if (!requireOrderToken(req, order)) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing x-order-token' });
  }

  return res.json({
    ok: true,
    orderId: order.orderId,
    sessionId: order.sessionId || order.orderId,
    status: order.status,
    paid: order.status === 'PAID',
    latePayment: Boolean(order.latePayment),
    baseAmount: order.baseAmount ?? order.amount,
    amount: order.amount,
    expiresAt: order.expiresAt || null,
    paidAt: order.paidAt,
    transactionId: order.transactionId,
  });
}));

app.post('/api/orders/:orderId/cancel', asyncRoute(async (req, res) => {
  const order = await getOrder(req.params.orderId);
  if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });
  if (!requireOrderToken(req, order)) {
    return res.status(401).json({ ok: false, error: 'Invalid or missing x-order-token' });
  }
  if (order.status === 'PAID') {
    return res.status(400).json({ ok: false, error: 'Order is already paid' });
  }

  const cancelledOrder = await updateOrder(order.orderId, {
    status: 'CANCELLED',
    cancelledAt: new Date().toISOString(),
  }, ['PENDING', 'EXPIRED', 'CANCELLED']);
  if (!cancelledOrder) {
    const updatedOrder = await getOrder(order.orderId);
    if (updatedOrder?.status === 'PAID') {
      return res.status(400).json({ ok: false, error: 'Order is already paid' });
    }
    return res.status(404).json({ ok: false, error: 'Order not found' });
  }

  return res.json({
    ok: true,
    orderId: cancelledOrder.orderId,
    sessionId: cancelledOrder.sessionId || cancelledOrder.orderId,
    status: cancelledOrder.status,
  });
}));

app.get('/api/orders', requireApiKey, asyncRoute(async (_req, res) => {
  await expireOldOrders();
  const orders = await listOrders(50);
  res.json({ ok: true, orders: orders.map((order) => publicOrder({
    ...order,
    upiLink: paymentLink(order),
  })) });
}));

app.post('/api/webhook/notification', requireApiKey, (_req, res) => {
  res.status(410).json({
    ok: false,
    error: 'Browser and device notifications cannot verify payments; Gmail IMAP verification is required',
  });
});

app.get('/api/transactions', requireApiKey, asyncRoute(async (_req, res) => {
  const transactions = await listTransactions(50);
  res.json({ ok: true, transactions });
}));

app.use((error, _req, res, _next) => {
  console.error('Request failed:', error.message);
  res.status(500).json({ ok: false, error: 'Internal server error' });
});

export function startServer() {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`CUTCRAFT Gateway running on http://0.0.0.0:${PORT}`);
    startEmailPoller({ expiryMinutes: ORDER_EXPIRY_MINUTES });
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer();
}

export { app };

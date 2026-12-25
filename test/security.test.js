import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { parseFamNotification } from '../src/parser.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutcraft-gateway-test-'));
process.env.API_KEY = 'test-api-key-'.padEnd(40, 'x');
process.env.DB_PATH = path.join(tempDir, 'db.json');
process.env.ALLOWED_ORIGINS = 'https://store.example';
process.env.MAX_ORDER_AMOUNT = '100000';

const { app } = await import('../src/server.js');
const { matchOrderForTransaction, readDb } = await import('../src/store.js');
let server;
let baseUrl;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function createOrder(amount = 100, uniquePaise = false) {
  const response = await fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.API_KEY },
    body: JSON.stringify({ amount, uniquePaise }),
  });
  return { response, body: await response.json() };
}

test('startup refuses a missing API key', () => {
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "await import('./src/server.js')"],
    {
      cwd: process.cwd(),
      env: { ...process.env, API_KEY: '' },
      encoding: 'utf8',
    }
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /API_KEY must be configured/);

  const weakKey = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "await import('./src/server.js')"],
    {
      cwd: process.cwd(),
      env: { ...process.env, API_KEY: 'too-short' },
      encoding: 'utf8',
    }
  );
  assert.notEqual(weakKey.status, 0);
  assert.match(weakKey.stderr, /API_KEY must be configured/);
});

test('API key is required and query-string credentials are rejected', async () => {
  const missing = await fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ amount: 100 }),
  });
  assert.equal(missing.status, 401);

  const query = await fetch(`${baseUrl}/api/orders?apiKey=${encodeURIComponent(process.env.API_KEY)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ amount: 100 }),
  });
  assert.equal(query.status, 401);

  const invalid = await fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'wrong-key' },
    body: JSON.stringify({ amount: 100 }),
  });
  assert.equal(invalid.status, 401);

  assert.equal((await fetch(`${baseUrl}/api/orders`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/transactions`)).status, 401);
  const legacyWebhook = await fetch(`${baseUrl}/api/webhook/notification`, {
    method: 'POST',
    headers: { 'x-api-key': process.env.API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Received ₹100' }),
  });
  assert.equal(legacyWebhook.status, 410);
});

test('CORS only returns access for configured origins', async () => {
  const allowed = await fetch(`${baseUrl}/health`, { headers: { origin: 'https://store.example' } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://store.example');

  const denied = await fetch(`${baseUrl}/health`, { headers: { origin: 'https://attacker.example' } });
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
});

test('order creation validates amounts and stores only a hash of the order token', async () => {
  for (const amount of [0, -5, 100000.01, '1.001', '1,000']) {
    const { response } = await createOrder(amount);
    assert.equal(response.status, 400, `unexpectedly accepted amount ${amount}`);
  }

  const { response, body } = await createOrder(100);
  assert.equal(response.status, 201);
  assert.equal(typeof body.orderToken, 'string');
  assert.equal(body.order.orderTokenHash, undefined);
  const db = readDb();
  assert.match(db.orders[0].orderTokenHash, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(db).includes(body.orderToken), false);
});

test('status and cancellation require the order-specific token', async () => {
  const { body } = await createOrder();
  const url = `${baseUrl}/api/orders/${body.order.orderId}`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { 'x-order-token': 'wrong' } })).status, 401);
  assert.equal((await fetch(url, { headers: { 'x-order-token': body.orderToken } })).status, 200);

  const cancelled = await fetch(`${url}/cancel`, {
    method: 'POST',
    headers: { 'x-order-token': body.orderToken },
  });
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json()).status, 'CANCELLED');
});

function makeOrder(orderId, amount, status = 'PENDING') {
  return {
    orderId,
    amount,
    status,
    createdAt: new Date().toISOString(),
    paidAt: null,
    transactionId: null,
  };
}

function makeTransaction(overrides = {}) {
  return {
    txId: `TX_${crypto.randomBytes(4).toString('hex')}`,
    amount: 125,
    utr: '123456789012',
    raw: 'Payment received Rs. 125',
    receivedAt: new Date().toISOString(),
    matchedOrderId: null,
    ...overrides,
  };
}

test('payment reference selects the matching order', () => {
  const referenced = makeOrder('FAM_AAAAAAAA', 125);
  const other = makeOrder('FAM_BBBBBBBB', 125);
  const db = { orders: [referenced, other], transactions: [] };

  const transaction = makeTransaction({ raw: 'Payment received Rs. 125 FAM_AAAAAAAA' });
  assert.equal(matchOrderForTransaction(db, transaction), referenced);
  assert.equal(referenced.status, 'PAID');
  assert.equal(other.status, 'PENDING');
});

test('same amount without an order reference cannot mark an order paid', () => {
  const order = makeOrder('FAM_CCCCCCCC', 125);
  const db = { orders: [order], transactions: [] };
  const transaction = makeTransaction({ raw: 'Payment received Rs. 125' });

  assert.equal(matchOrderForTransaction(db, transaction), null);
  assert.equal(transaction.matchReason, 'missing_order_reference');
  assert.equal(order.status, 'PENDING');
  assert.equal(order.paidAt, null);
});

test('matching reference with a wrong amount or unknown reference is rejected', () => {
  const order = makeOrder('FAM_DDDDDDDD', 125);
  const db = { orders: [order], transactions: [] };

  const wrongAmount = makeTransaction({
    amount: 124,
    raw: 'Payment received Rs. 124 FAM_DDDDDDDD',
  });
  assert.equal(matchOrderForTransaction(db, wrongAmount), null);
  assert.equal(wrongAmount.matchReason, 'order_reference_mismatch');

  const unknownReference = makeTransaction({
    raw: 'Payment received Rs. 125 FAM_FFFFFFFF',
  });
  assert.equal(matchOrderForTransaction(db, unknownReference), null);
  assert.equal(unknownReference.matchReason, 'order_reference_mismatch');
  assert.equal(order.status, 'PENDING');
});

test('payment parser accepts valid grouped amounts and rejects malformed precision/grouping', () => {
  assert.equal(parseFamNotification({ text: 'Received ₹1,250.50 from Customer' }).amount, 1250.5);
  assert.equal(parseFamNotification({ text: 'Received ₹1,2 from Customer' }), null);
  assert.equal(parseFamNotification({ text: 'Received ₹5.999 from Customer' }), null);
});

test('duplicate transaction references cannot pay another order', () => {
  const first = makeOrder('FAM_EEEEEEEE', 125);
  const db = { orders: [first], transactions: [] };
  const originalTransaction = makeTransaction({ raw: 'Payment received Rs. 125 FAM_EEEEEEEE' });
  assert.equal(matchOrderForTransaction(db, originalTransaction), first);
  db.transactions.push(originalTransaction);

  const second = makeOrder('FAM_FFFFFFFF', 125);
  db.orders.push(second);
  const duplicate = makeTransaction({ raw: 'Payment received Rs. 125 FAM_FFFFFFFF' });
  assert.equal(matchOrderForTransaction(db, duplicate), null);
  assert.equal(duplicate.matchReason, 'duplicate_transaction');
  assert.equal(second.status, 'PENDING');
});

test('damaged database reads fail without replacing the original file', () => {
  const databasePath = process.env.DB_PATH;
  fs.writeFileSync(databasePath, '{damaged');
  assert.throws(() => readDb(), /Database is damaged or invalid/);
  assert.equal(fs.readFileSync(databasePath, 'utf8'), '{damaged');
});

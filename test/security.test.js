import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';

process.env.API_KEY = 'test-api-key-'.padEnd(40, 'x');
process.env.SUPABASE_URL = 'https://supabase.test';
process.env.SUPABASE_SECRET_KEY = 'test-only-supabase-secret';
process.env.ALLOWED_ORIGINS = 'https://store.example';
process.env.MAX_ORDER_AMOUNT = '100000';
process.env.GMAIL_ALLOWED_SENDERS = 'payments@example.test';

const nativeFetch = globalThis.fetch;
const database = {
  orders: new Map(),
  transactions: new Map(),
  processed_email_ids: new Map(),
};
let failNextRpc = false;

function response(data, status = 200) {
  return new Response(data === null ? null : JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function matchesFilter(row, key, expression) {
  if (expression.startsWith('eq.')) return String(row[key]) === expression.slice(3);
  if (expression.startsWith('lt.')) return String(row[key]) < expression.slice(3);
  if (expression.startsWith('in.(')) {
    return expression.slice(4, -1).split(',').includes(String(row[key]));
  }
  return true;
}

async function mockSupabaseFetch(input, options = {}) {
  const url = new URL(input);
  if (url.origin !== process.env.SUPABASE_URL) {
    return nativeFetch(input, options);
  }

  assert.equal(options.headers.apikey, process.env.SUPABASE_SECRET_KEY);
  assert.equal(options.headers.authorization, undefined);
  const table = url.pathname.split('/').at(-1);
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : null;

  if (table === 'process_payment_notification') {
    if (failNextRpc) {
      failNextRpc = false;
      return response({ message: 'temporary database failure' }, 500);
    }
    const transaction = body;
    const existingTx = database.transactions.get(transaction.p_tx_id);
    if (existingTx) {
      return response({
        transaction: existingTx,
        matched_order_id: existingTx.matched_order_id,
        match_reason: existingTx.match_reason,
        idempotent: true,
      });
    }

    const references = [...new Set(transaction.p_raw?.toUpperCase().match(/FAM_[A-F0-9]{8}/g) || [])];
    let matchReason = null;
    let order = null;
    if (references.length === 0) {
      matchReason = 'missing_order_reference';
    } else if (references.length !== 1 || references[0] !== transaction.p_order_reference) {
      matchReason = 'order_reference_mismatch';
    } else {
      const candidate = database.orders.get(transaction.p_order_reference);
      if (
        candidate &&
        Number(candidate.amount) === Number(transaction.p_amount) &&
        ['PENDING', 'EXPIRED'].includes(candidate.status)
      ) {
        order = candidate;
      } else {
        matchReason = 'order_reference_mismatch';
      }
    }

    const duplicateUtr = transaction.p_utr &&
      [...database.transactions.values()].some(
        (existing) => existing.utr?.toUpperCase() === transaction.p_utr.toUpperCase()
      );
    if (duplicateUtr) {
      order = null;
      matchReason = 'duplicate_transaction';
    }

    const row = {
      tx_id: transaction.p_tx_id,
      utr: duplicateUtr ? null : transaction.p_utr,
      amount: transaction.p_amount,
      raw: transaction.p_raw,
      received_at: transaction.p_received_at,
      matched_order_id: order?.order_id || null,
      match_reason: matchReason,
      sender: transaction.p_sender,
      source: transaction.p_source,
    };
    database.transactions.set(row.tx_id, row);
    if (order) {
      const latePayment = order.status === 'EXPIRED';
      order.status = 'PAID';
      order.paid_at = transaction.p_received_at;
      order.transaction_id = transaction.p_tx_id;
      order.late_payment = latePayment;
    }
    return response({
      transaction: row,
      matched_order_id: row.matched_order_id,
      match_reason: row.match_reason,
      idempotent: false,
    });
  }

  const rows = database[table];
  assert.ok(rows instanceof Map, `unexpected Supabase table: ${table}`);
  if (method === 'POST') {
    if (table === 'processed_email_ids') {
      rows.set(body.email_id, body);
      return response(null, 201);
    }
    const primaryKey = table === 'orders' ? 'order_id' : 'tx_id';
    if (rows.has(body[primaryKey])) return response({ message: 'duplicate key' }, 409);
    rows.set(body[primaryKey], body);
    return response([body], 201);
  }

  if (method === 'PATCH') {
    const updated = [];
    for (const row of rows.values()) {
      const filters = [...url.searchParams.entries()].filter(([key]) => !['select'].includes(key));
      if (filters.every(([key, value]) => matchesFilter(row, key, value))) {
        Object.assign(row, body);
        updated.push(row);
      }
    }
    return response(updated);
  }

  let results = [...rows.values()];
  for (const [key, value] of url.searchParams.entries()) {
    if (['select', 'order', 'limit'].includes(key)) continue;
    results = results.filter((row) => matchesFilter(row, key, value));
  }
  if (url.searchParams.has('order')) {
    results.sort((a, b) => String(b.created_at || b.received_at).localeCompare(String(a.created_at || a.received_at)));
  }
  if (url.searchParams.has('limit')) results = results.slice(0, Number(url.searchParams.get('limit')));
  return response(results);
}

globalThis.fetch = mockSupabaseFetch;

const { app } = await import('../src/server.js');
const {
  isEmailProcessed,
  markEmailProcessed,
  processEmailTransaction,
} = await import('../src/store.js');
const { pollGmailOnce } = await import('../src/emailPoller.js');
let server;
let baseUrl;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  for (const table of Object.values(database)) table.clear();
  failNextRpc = false;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  globalThis.fetch = nativeFetch;
});

async function createOrder(amount = 100, uniquePaise = false, { publicFlow = false, ip = '192.0.2.1' } = {}) {
  const response = await nativeFetch(`${baseUrl}${publicFlow ? '/api/public/orders' : '/api/orders'}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.API_KEY,
      ...(publicFlow ? { 'x-forwarded-for': ip } : {}),
    },
    body: JSON.stringify({ amount, uniquePaise }),
  });
  return { response, body: await response.json() };
}

test('startup requires API_KEY and Supabase backend credentials', () => {
  const missingApiKey = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "await import('./src/server.js')"],
    {
      cwd: process.cwd(),
      env: { ...process.env, API_KEY: '' },
      encoding: 'utf8',
    }
  );
  assert.notEqual(missingApiKey.status, 0);
  assert.match(missingApiKey.stderr, /API_KEY must be configured/);

  const missingSupabase = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "await import('./src/server.js')"],
    {
      cwd: process.cwd(),
      env: { ...process.env, SUPABASE_SECRET_KEY: '' },
      encoding: 'utf8',
    }
  );
  assert.notEqual(missingSupabase.status, 0);
  assert.match(missingSupabase.stderr, /SUPABASE_SECRET_KEY must be configured/);
});

test('admin endpoints reject missing API key and public order creation does not require it', async () => {
  assert.equal((await nativeFetch(`${baseUrl}/api/orders`)).status, 401);
  assert.equal((await nativeFetch(`${baseUrl}/api/transactions`)).status, 401);

  const publicOrder = await nativeFetch(`${baseUrl}/api/public/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.9' },
    body: JSON.stringify({ amount: 100 }),
  });
  assert.equal(publicOrder.status, 201);

  const queryKey = await nativeFetch(
    `${baseUrl}/api/orders?apiKey=${encodeURIComponent(process.env.API_KEY)}`
  );
  assert.equal(queryKey.status, 401);
});

test('public order creation is rate-limited', async () => {
  for (let index = 0; index < 10; index++) {
    const { response } = await createOrder(100, false, { publicFlow: true, ip: '192.0.2.50' });
    assert.equal(response.status, 201);
  }
  const limited = await createOrder(100, false, { publicFlow: true, ip: '192.0.2.50' });
  assert.equal(limited.response.status, 429);
});

test('CORS only returns access for configured origins', async () => {
  const allowed = await nativeFetch(`${baseUrl}/health`, { headers: { origin: 'https://store.example' } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://store.example');

  const denied = await nativeFetch(`${baseUrl}/health`, { headers: { origin: 'https://attacker.example' } });
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
});

test('order creation persists snake_case Supabase fields and returns the UPI link and one-time token', async () => {
  const { response, body } = await createOrder(100);
  assert.equal(response.status, 201);
  assert.equal(typeof body.orderToken, 'string');
  assert.match(body.order.upiLink, /^upi:\/\/pay\?/);
  assert.equal(body.order.orderTokenHash, undefined);

  const row = database.orders.get(body.order.orderId);
  assert.equal(row.order_id, body.order.orderId);
  assert.equal(row.order_token_hash, crypto.createHash('sha256').update(body.orderToken).digest('hex'));
  assert.equal(row.amount, 100);
  assert.equal(row.status, 'PENDING');
  assert.equal(row.orderTokenHash, undefined);
  assert.equal(JSON.stringify(row).includes(body.orderToken), false);
});

test('public order creation validates amount and max amount', async () => {
  for (const amount of [0, -5, 100000.01, '1.001', '1,000']) {
    const { response } = await createOrder(amount, false, { publicFlow: true, ip: `192.0.2.${amount}` });
    assert.equal(response.status, 400, `unexpectedly accepted amount ${amount}`);
  }
});

test('order status and cancellation require the per-order token and persist changes', async () => {
  const { body } = await createOrder(100);
  const url = `${baseUrl}/api/orders/${body.order.orderId}`;
  assert.equal((await nativeFetch(url)).status, 401);
  assert.equal((await nativeFetch(url, { headers: { 'x-order-token': 'wrong' } })).status, 401);

  const status = await nativeFetch(url, { headers: { 'x-order-token': body.orderToken } });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).status, 'PENDING');

  const cancelled = await nativeFetch(`${url}/cancel`, {
    method: 'POST',
    headers: { 'x-order-token': body.orderToken },
  });
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json()).status, 'CANCELLED');
  assert.equal(database.orders.get(body.order.orderId).status, 'CANCELLED');
});

function makeOrder(orderId, amount, status = 'PENDING') {
  return {
    order_id: orderId,
    amount,
    status,
    order_token_hash: 'hash',
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60000).toISOString(),
  };
}

function makeTransaction(overrides = {}) {
  return {
    txId: `TX_${crypto.randomBytes(4).toString('hex')}`,
    amount: 125,
    utr: crypto.randomBytes(8).toString('hex'),
    raw: 'Payment received Rs. 125',
    sender: 'Customer',
    source: 'email:INBOX',
    receivedAt: new Date().toISOString(),
    ...overrides,
  };
}

async function processNotification(transaction, orderReference = null) {
  return processEmailTransaction(transaction, orderReference);
}

test('notification reference and exact amount are required to persist PAID status', async () => {
  const order = makeOrder('FAM_AAAAAAAA', 125);
  database.orders.set(order.order_id, order);

  const noReference = await processNotification(makeTransaction());
  assert.equal(noReference.matchedOrderId, null);
  assert.equal(noReference.matchReason, 'missing_order_reference');
  assert.equal(order.status, 'PENDING');

  const wrongAmount = await processNotification(
    makeTransaction({
      txId: 'TX_WRONG_AMOUNT',
      amount: 124,
      raw: 'Payment received Rs. 124 FAM_AAAAAAAA',
    }),
    'FAM_AAAAAAAA'
  );
  assert.equal(wrongAmount.matchReason, 'order_reference_mismatch');
  assert.equal(order.status, 'PENDING');

  const matched = await processNotification(
    makeTransaction({
      txId: 'TX_EXACT_MATCH',
      raw: 'Payment received Rs. 125 FAM_AAAAAAAA',
    }),
    'FAM_AAAAAAAA'
  );
  assert.equal(matched.matchedOrderId, 'FAM_AAAAAAAA');
  assert.equal(database.transactions.get('TX_EXACT_MATCH').matched_order_id, 'FAM_AAAAAAAA');
  assert.equal(order.status, 'PAID');
});

test('unknown reference cannot match by amount', async () => {
  const order = makeOrder('FAM_BBBBBBBB', 125);
  database.orders.set(order.order_id, order);

  const result = await processNotification(
    makeTransaction({ raw: 'Payment received Rs. 125 FAM_CCCCCCCC' }),
    'FAM_CCCCCCCC'
  );
  assert.equal(result.matchReason, 'order_reference_mismatch');
  assert.equal(order.status, 'PENDING');
});

test('duplicate UTR is persisted as unmatched and cannot pay another order', async () => {
  const first = makeOrder('FAM_DDDDDDDD', 125);
  const second = makeOrder('FAM_EEEEEEEE', 125);
  database.orders.set(first.order_id, first);
  database.orders.set(second.order_id, second);
  const utr = '123456789012';

  const original = await processNotification(
    makeTransaction({ txId: 'TX_UTR_1', utr, raw: 'Received Rs. 125 FAM_DDDDDDDD' }),
    'FAM_DDDDDDDD'
  );
  assert.equal(original.matchedOrderId, first.order_id);

  const duplicate = await processNotification(
    makeTransaction({
      txId: 'TX_UTR_2',
      utr,
      raw: 'Received Rs. 125 FAM_EEEEEEEE',
    }),
    'FAM_EEEEEEEE'
  );
  assert.equal(duplicate.matchReason, 'duplicate_transaction');
  assert.equal(second.status, 'PENDING');
  assert.equal(database.transactions.get('TX_UTR_2').utr, null);
});

test('processed Gmail IDs persist and transaction writes are idempotent', async () => {
  const emailId = '<payment@example.test>';
  assert.equal(await isEmailProcessed(emailId), false);
  await markEmailProcessed(emailId);
  assert.equal(await isEmailProcessed(emailId), true);

  const transaction = makeTransaction({ txId: 'TX_IDEMPOTENT', raw: 'Payment Rs 4 FAM_FFFFFFFF' });
  const first = await processNotification(transaction, 'FAM_FFFFFFFF');
  const second = await processNotification(transaction, 'FAM_FFFFFFFF');
  assert.equal(first.idempotent, false);
  assert.equal(second.idempotent, true);
  assert.equal(database.transactions.size, 1);
});

test('Gmail sender validation and database failures do not consume email IDs', async () => {
  const order = makeOrder('FAM_88888888', 125);
  database.orders.set(order.order_id, order);
  const message = {
    uid: 1,
    envelope: {
      messageId: '<retry@example.test>',
      subject: 'Payment received',
      from: [{ address: 'attacker@example.test' }],
    },
    source: Buffer.from('Payment received Rs. 125 FAM_88888888'),
  };
  const createClient = () => ({
    async connect() {},
    async logout() {},
    async getMailboxLock(folder) {
      if (folder !== 'INBOX') throw new Error('mailbox unavailable');
      return { release() {} };
    },
    async search() {
      return [1];
    },
    async *fetch() {
      yield message;
    },
  });
  const options = { user: 'test@example.test', pass: 'not-a-real-password', createClient };

  await pollGmailOnce(options);
  assert.equal(await isEmailProcessed(message.envelope.messageId), false);

  message.envelope.from[0].address = 'payments@example.test';
  failNextRpc = true;
  await assert.rejects(pollGmailOnce(options), /Supabase request failed/);
  assert.equal(await isEmailProcessed(message.envelope.messageId), false);

  const result = await pollGmailOnce(options);
  assert.equal(result.matchedCount, 1);
  assert.equal(await isEmailProcessed(message.envelope.messageId), true);
  assert.equal(order.status, 'PAID');
});

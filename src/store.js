const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || '';

export function assertSupabaseConfig() {
  if (!SUPABASE_URL || !/^https:\/\/[^/]+$/.test(SUPABASE_URL)) {
    throw new Error('SUPABASE_URL must be a valid HTTPS URL');
  }
  if (!SUPABASE_SECRET_KEY) {
    throw new Error('SUPABASE_SECRET_KEY must be configured');
  }
}

function mapOrder(row) {
  if (!row) return null;
  return {
    orderId: row.order_id,
    sessionId: row.order_id,
    orderTokenHash: row.order_token_hash,
    deviceId: row.device_id,
    baseAmount: Number(row.base_amount ?? row.amount),
    amount: Number(row.amount),
    note: row.note ?? row.order_id,
    metadata: row.metadata || {},
    status: row.status,
    latePayment: Boolean(row.late_payment),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    paidAt: row.paid_at,
    transactionId: row.transaction_id,
    cancelledAt: row.cancelled_at,
  };
}

function mapTransaction(row) {
  if (!row) return null;
  return {
    txId: row.tx_id,
    amount: Number(row.amount),
    sender: row.sender,
    utr: row.utr,
    source: row.source,
    raw: row.raw,
    receivedAt: row.received_at,
    matchedOrderId: row.matched_order_id,
    matchReason: row.match_reason,
  };
}

async function request(path, { method = 'GET', query, body, prefer } = {}) {
  assertSupabaseConfig();
  const url = new URL(`${SUPABASE_URL}/rest/v1/${path}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
  }

  const headers = {
    apikey: SUPABASE_SECRET_KEY,
    'Content-Type': 'application/json',
    'Accept-Profile': 'public',
    'Content-Profile': 'public',
  };
  if (prefer) headers.Prefer = prefer;

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    throw new Error(`Supabase request failed: ${error.message}`, { cause: error });
  }

  const text = await response.text();
  let result = null;
  if (text) {
    try {
      result = JSON.parse(text);
    } catch {
      throw new Error(`Supabase returned an invalid response (HTTP ${response.status})`);
    }
  }
  if (!response.ok) {
    const detail = result?.message || result?.hint || `HTTP ${response.status}`;
    throw new Error(`Supabase request failed: ${detail}`);
  }
  return result;
}

export async function createOrder(order) {
  const rows = await request('orders', {
    method: 'POST',
    prefer: 'return=representation',
    body: {
      order_id: order.orderId,
      amount: order.amount,
      status: order.status,
      order_token_hash: order.orderTokenHash,
      created_at: order.createdAt,
      paid_at: order.paidAt,
      transaction_id: order.transactionId,
      late_payment: order.latePayment,
      base_amount: order.baseAmount,
      device_id: order.deviceId,
      note: order.note,
      metadata: order.metadata,
      expires_at: order.expiresAt,
      cancelled_at: order.cancelledAt,
    },
  });
  return mapOrder(rows?.[0]);
}

export async function getOrder(orderId) {
  const rows = await request('orders', {
    query: { select: '*', order_id: `eq.${orderId}`, limit: '1' },
  });
  return mapOrder(rows?.[0]);
}

export async function listPendingOrders() {
  const rows = await request('orders', {
    query: {\n      select: 'order_id,amount,status,device_id',\n      status: 'in.(PENDING,EXPIRED)',\n      created_at: `gte.${new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()}`,\n    },
  });
  return (rows || []).map((row) => ({
    orderId: row.order_id,
    amount: Number(row.amount),
    status: row.status,
    deviceId: row.device_id,
  }));
}

export async function listOrders(limit = 50) {
  const rows = await request('orders', {
    query: { select: '*', order: 'created_at.desc', limit: String(limit) },
  });
  return (rows || []).map(mapOrder);
}

export async function updateOrder(orderId, fields, expectedStatuses) {
  const columnNames = {
    status: 'status',
    paidAt: 'paid_at',
    transactionId: 'transaction_id',
    latePayment: 'late_payment',
    cancelledAt: 'cancelled_at',
  };
  const body = {};
  for (const [key, value] of Object.entries(fields)) {
    const column = columnNames[key];
    if (!column) throw new Error(`Unsupported order field: ${key}`);
    body[column] = value;
  }
  const rows = await request('orders', {
    method: 'PATCH',
    query: {
      order_id: `eq.${orderId}`,
      select: '*',
      ...(expectedStatuses ? { status: `in.(${expectedStatuses.join(',')})` } : {}),
    },
    body,
    prefer: 'return=representation',
  });
  return mapOrder(rows?.[0]);
}

export async function expireOldOrders() {
  const rows = await request('orders', {
    method: 'PATCH',
    query: { status: 'eq.PENDING', expires_at: `lt.${new Date().toISOString()}`, select: 'order_id' },
    body: { status: 'EXPIRED' },
    prefer: 'return=representation',
  });
  return Boolean(rows?.length);
}

export async function listTransactions(limit = 50) {
  const rows = await request('transactions', {
    query: { select: '*', order: 'received_at.desc', limit: String(limit) },
  });
  return (rows || []).map(mapTransaction);
}

export async function isEmailProcessed(emailId) {
  const rows = await request('processed_email_ids', {
    query: { select: 'email_id', email_id: `eq.${emailId}`, limit: '1' },
  });
  return Boolean(rows?.length);
}

export async function markEmailProcessed(emailId) {
  await request('processed_email_ids', {
    method: 'POST',
    query: { on_conflict: 'email_id' },
    body: { email_id: emailId },
    prefer: 'resolution=ignore-duplicates,return=minimal',
  });
}

export async function processEmailTransaction(transaction, orderReference) {
  const result = await request('rpc/process_payment_notification', {
    method: 'POST',
    body: {
      p_tx_id: transaction.txId,
      p_utr: transaction.utr,
      p_amount: transaction.amount,
      p_raw: transaction.raw,
      p_received_at: transaction.receivedAt,
      p_order_reference: orderReference,
      p_sender: transaction.sender,
      p_source: transaction.source,
    },
  });
  return {
    transaction: mapTransaction(result?.transaction),
    matchedOrderId: result?.matched_order_id || null,
    matchReason: result?.match_reason || null,
    idempotent: Boolean(result?.idempotent),
  };
}

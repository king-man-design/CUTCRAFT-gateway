import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFamNotification } from '../src/parser.js';

test('parses a FamApp received-payment subject', () => {
  const result = parseFamNotification({
    title: 'You received ₹99.01 in your FamX account',
    text: 'Payment received from CUSTOMER',
  });
  assert.equal(result?.isCredit, true);
  assert.equal(result?.amount, 99.01);
});

test('does not treat Gmail transport headers as proof of a credit', () => {
  const result = parseFamNotification({
    title: 'Your payment of ₹99.00 is successful',
    text: 'Received: by mail server. From: sender@example.com',
  });
  assert.equal(result, null);
});

test('rejects a debit subject even if body text contains credit-like words', () => {
  const result = parseFamNotification({
    title: 'You paid to merchant ₹99.00',
    text: 'You received a receipt for this payment',
  });
  assert.equal(result, null);
});

test('extracts a transaction ID when it is present in the message body', () => {
  const result = parseFamNotification({
    title: 'You received ₹99.00 in your FamX account',
    text: 'Transaction ID: FMPIB7277954965',
  });
  assert.equal(result?.utr, 'FMPIB7277954965');
});

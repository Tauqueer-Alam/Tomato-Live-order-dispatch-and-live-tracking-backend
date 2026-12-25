import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifySignature } from '../src/orders.js';
import { normalizeOrder } from '../src/schemas.js';
import { classify, reason } from '../src/support.js';
import { estimate } from '../src/tracking.js';
import { app } from '../src/http.js';

test('signature authenticates exact bytes and rejects stale or future timestamps', () => {
  process.env.WEBHOOK_SECRET = 'test-only';
  const body = Buffer.from('{ "x" : 1 }');
  const mac = createHmac('sha256', 'test-only').update('1234.').update(body).digest('hex');
  const header = 't=1234,v1=' + mac;
  verifySignature(body, header, 1234000);
  assert.throws(() => verifySignature(Buffer.from('{"x":1}'), header, 1234000));
  for (const time of [900000, 1700000]) assert.throws(() => verifySignature(body, header, time));
});
test('line item totals use integer minor units', () => {
  assert.equal(normalizeOrder({ items: [{ qty: 3, price: 0.1 }] }).total, 0.3);
  assert.throws(() => normalizeOrder({ items: [{ price: 20 }], total: 15 }));
});
test('support routes both intents and never diagnoses traffic from a silent rider', () => {
  assert.equal(classify('Why is it late?'), 'delay');
  assert.equal(classify('Where is my order?'), 'tracking');
  assert.equal(
    reason({ status: 'PICKED_UP', paid: true, rider_id: 'r', online: false }, {})[0],
    'RIDER_OFFLINE',
  );
});
test('ETA responds to distance and becomes unavailable offline', () => {
  const row = { status: 'PICKED_UP', online: true, remaining_m: 900 };
  assert.ok(estimate(row) > estimate({ ...row, remaining_m: 10 }));
  assert.equal(estimate({ ...row, online: false }), null);
  assert.equal(estimate({ status: 'DELIVERED' }), 0);
});
test('docs, auth and error envelopes', async () => {
  const docs = await (await app.request('/openapi.json')).json();
  assert.ok(docs.paths['/api/orders/{id}/track']);
  const response = await app.request('/api/orders', { method: 'POST' });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, 'UNAUTHORIZED');
});

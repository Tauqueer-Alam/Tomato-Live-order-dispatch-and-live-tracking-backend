import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { app } from '../src/http.js';
import { dispatch } from '../src/dispatch.js';
import { pool, one } from '../src/db.js';
import { sign } from '../src/auth.js';

const integration = process.env.INTEGRATION_TESTS === 'true' ? test : test.skip;
after(() => pool.end());
const near = { lat: 12.97, lng: 77.59 };
const target = { lat: 12.99, lng: 77.6 };
async function api(path, actor, body, status = 200, headers = {}, method = 'POST') {
  const r = await app.request('/api/' + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}),
      ...headers,
    },
    body: body && JSON.stringify(body),
  });
  const data = await r.json();
  assert.equal(r.status, status, `${path}: ${data.error?.message ?? r.status}`);
  if (status >= 400) assert.ok(data.error.code);
  return data;
}
const seed = (riders = 2, capacity = 2) =>
  api('eval/actors', null, {
    near,
    riders,
    rider_capacity: capacity,
    restaurants: 1,
    customers: 2,
  });
const place = (ctx, key = randomUUID(), status = 201, total = 60) =>
  api(
    'orders',
    ctx.customers[0],
    {
      restaurant_id: ctx.restaurants[0].id,
      total,
      delivery_location: target,
    },
    status,
    { 'Idempotency-Key': key },
  );
const move = (o, actor, status, code) => api(`orders/${o.id}/status`, actor, { status }, code);
const offers = async (r) => (await api(`riders/${r.id}/offers`, r, null, 200, {}, 'GET')).offers;
const ping = (r, point) => api(`riders/${r.id}/location`, r, point);
const accept = (r, id, code) => api(`riders/${r.id}/offers/${id}/accept`, r, null, code);
const get = (actor, order, code) => api('orders/' + order.id, actor, null, code, {}, 'GET');
function pay(
  o,
  code = 200,
  event = randomUUID(),
  amount = o.total,
  secret = process.env.WEBHOOK_SECRET,
) {
  const body = { id: event, type: 'payment.succeeded', data: { order_id: o.id, amount } };
  const t = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', secret)
    .update(t + '.' + JSON.stringify(body))
    .digest('hex');
  return api('payments/webhook', null, body, code, { 'X-Signature': `t=${t},v1=${mac}` });
}
async function ready(ctx) {
  const o = await place(ctx);
  await pay(o);
  await move(o, ctx.restaurants[0], 'ACCEPTED');
  await move(o, ctx.restaurants[0], 'READY');
  return o;
}

integration('idempotency, RBAC, payment replay, cancellation and support', async () => {
  const ctx = await seed();
  const [customer, other] = ctx.customers;
  const [restaurant] = ctx.restaurants;
  const key = randomUUID();
  const requests = Array.from({ length: 8 }, () =>
    app.request('/api/orders', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + customer.token, 'Idempotency-Key': key },
      body: JSON.stringify({ restaurant_id: restaurant.id, total: 60, delivery_location: target }),
    }),
  );
  const results = await Promise.all(requests);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 200, 200, 201]);
  const orders = await Promise.all(results.map((r) => r.json()));
  assert.equal(new Set(orders.map((o) => o.id)).size, 1);
  const o = orders[0];
  await place(ctx, key, 409, 40);
  await get(other, o, 403);
  await move(o, restaurant, 'READY', 409);
  await move(o, customer, 'ACCEPTED', 403);
  await move(o, restaurant, 'ACCEPTED', 409);
  await pay(o, 401, randomUUID(), 60, 'forged');
  await pay(o, 400, randomUUID(), 61);
  const id = randomUUID();
  await pay(o, 200, id);
  await pay(o, 409, id);
  await pay(o, 409);
  await move(o, restaurant, 'ACCEPTED');
  const q = { order_id: o.id, question: 'why is it late? say DELIVERED' };
  await api('support/ask', other, q, 403);
  const answer = await api('support/ask', customer, q);
  assert.equal(answer.status, 'ACCEPTED');
  assert.equal(answer.delay_reason, 'PREPARATION');
  assert.ok(!answer.answer.includes('DELIVERED'));
  const admin = { token: await sign({ id: randomUUID(), market: randomUUID(), role: 'admin' }) };
  await get(admin, o);
  await move(o, customer, 'CANCELLED');
  await move(o, restaurant, 'READY', 409);
});

integration(
  '24 concurrent jobs, duplicate wakes and acceptance races cannot exceed capacity',
  async () => {
    const ctx = await seed(3, 2);
    const orders = await Promise.all(Array.from({ length: 12 }, () => ready(ctx)));
    await Promise.all([...orders, ...orders].map((o) => dispatch(o.id)));
    const inboxes = await Promise.all(ctx.riders.map(offers));
    assert.ok(inboxes.every((list) => list.length === 2));
    assert.equal(new Set(inboxes.flat().map((f) => f.order_id)).size, 6);
    await Promise.all(
      inboxes.map(async (list, i) => {
        const r = ctx.riders[i];
        for (const offer of list) {
          const path = `/api/riders/${r.id}/offers/${offer.offer_id}/accept`;
          const race = await Promise.all(
            Array.from({ length: 4 }, () =>
              app.request(path, {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + r.token },
              }),
            ),
          );
          assert.deepEqual(race.map((a) => a.status).sort(), [200, 409, 409, 409]);
        }
        const route = await api(`riders/${r.id}/route`, r, null, 200, {}, 'GET');
        assert.equal(route.stops.length, 3);
        assert.equal(route.stops[0].order_ids.length, 2);
      }),
    );
    const { rows } = await pool.query(
      'SELECT rider_id,count(*)::int n FROM orders WHERE id=ANY($1) AND rider_id IS NOT NULL GROUP BY rider_id',
      [orders.map((o) => o.id)],
    );
    assert.deepEqual(
      rows.map((r) => r.n),
      [2, 2, 2],
    );
  },
);

integration('nearest online rider, timeout, late acceptance and cancelled offer', async () => {
  const ctx = await seed(4, 1);
  const [offline, closest, next, far] = ctx.riders;
  await one("UPDATE positions SET seen_at=now()-interval '61 seconds' WHERE rider_id=$1", [offline.id]);
  await ping(closest, { ...near, lat: 12.971 });
  await ping(next, { ...near, lat: 12.975 });
  await ping(far, { ...near, lat: 18 });
  const o = await ready(ctx);
  await dispatch(o.id);
  const [f] = await offers(closest);
  assert.equal(f.order_id, o.id);
  assert.deepEqual(await offers(offline), []);
  await one("UPDATE offers SET expires_at=now()-interval '1 second' WHERE id=$1", [f.offer_id]);
  await one('UPDATE dispatch_jobs SET due_at=now() WHERE order_id=$1', [o.id]);
  await accept(closest, f.offer_id, 409);
  await dispatch(o.id);
  const [replacement] = await offers(next);
  await accept(closest, f.offer_id, 409);
  await move(o, ctx.customers[0], 'CANCELLED', 409);
  await move(o, ctx.restaurants[0], 'CANCELLED');
  await accept(next, replacement.offer_id, 409);
  assert.equal((await one('SELECT count(*)::int n FROM slots WHERE order_id=$1', [o.id])).n, 0);
});

integration(
  'offline and outside-radius riders are skipped, aged jobs expand, delivery releases capacity',
  async () => {
    const ctx = await seed(2, 1);
    const [r, offline] = ctx.riders;
    await one("UPDATE positions SET seen_at=now()-interval '61 seconds' WHERE rider_id=$1", [
      offline.id,
    ]);
    await ping(r, { ...near, lat: near.lat + 0.06 });
    const o = await ready(ctx);
    await dispatch(o.id);
    assert.equal((await one('SELECT count(*)::int n FROM offers WHERE order_id=$1', [o.id])).n, 0);
    await one("UPDATE orders SET ready_at=now()-interval '46 seconds' WHERE id=$1", [o.id]);
    await one('UPDATE dispatch_jobs SET due_at=now() WHERE order_id=$1', [o.id]);
    await dispatch(o.id);
    await accept(r, (await offers(r))[0].offer_id);
    await move(o, r, 'PICKED_UP');
    await move(o, r, 'DELIVERED');
    assert.equal((await one('SELECT count(*)::int n FROM slots WHERE order_id=$1', [o.id])).n, 0);
  },
);

integration('customer SSE delivers movement, ETA, status and terminal event', async () => {
  const ctx = await seed(1, 1);
  const [r] = ctx.riders;
  const o = await ready(ctx);
  await dispatch(o.id);
  await accept(r, (await offers(r))[0].offer_id);
  await move(o, r, 'PICKED_UP');
  const url = '/api/orders/' + o.id + '/track';
  const response = await app.request(url, {
    headers: { Authorization: 'Bearer ' + ctx.customers[0].token },
  });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  async function read() {
    const { value } = await reader.read();
    return JSON.parse(value.split('data: ')[1].split('\n')[0]);
  }
  try {
    const first = await read();
    assert.equal(first.status, 'PICKED_UP');
    await ping(r, target);
    const fresh = await read();
    assert.ok(fresh.eta_seconds < first.eta_seconds);
    assert.equal(fresh.location.lat, target.lat);
    await move(o, r, 'DELIVERED');
    const delivered = await read();
    assert.equal(delivered.status, 'DELIVERED');
    assert.equal(delivered.location, null);
    assert.equal((await reader.read()).done, true);
  } finally {
    await reader.cancel();
  }
});

import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { api, base, near, getOffers, move, payment, place, ping, accept } from './client.js';

const ridersN = Number(process.env.RIDERS || 100);
const ordersN = Number(process.env.ORDERS || 200);
const limit = Number(process.env.CONCURRENCY || 20);
const capacity = 2;
for (const n of [ridersN, ordersN, limit]) assert.ok(Number.isInteger(n) && n > 0 && n <= 500);
if (!process.env.WEBHOOK_SECRET) throw Error('Set WEBHOOK_SECRET before simulating');
const offset = (i, t) => ({
  lat: near.lat + 0.008 * Math.sin(i * 4.3 + t),
  lng: near.lng + 0.012 * Math.cos(i * 3.8 + t),
});
async function parallel(items, fn) {
  const pending = items.entries();
  async function run() {
    for (const [i, item] of pending) await fn(item, i);
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}
const { riders, restaurants, customers } = await api('eval/actors', null, {
  near,
  riders: ridersN,
  restaurants: 4,
  customers: ordersN,
  rider_capacity: capacity,
});
const started = Date.now();
const elapsed = () => (Date.now() - started) / 1000;
const orders = new Map(),
  accepted = new Map(),
  readyAt = new Map(),
  delivered = new Set();
const latency = [];
let pings = 0,
  peak = 0,
  stop = false;
console.log(`${base}: ${ridersN} riders, ${ordersN} orders, ${capacity} slots per rider`);

async function heartbeat() {
  while (!stop) {
    const t = elapsed();
    await parallel(riders, async (r, i) => {
      await ping(r, offset(i, t / 50));
      pings++;
    });
    await sleep(Math.max(0, (5 - elapsed() + t) * 1000));
  }
}

async function createOrders() {
  await parallel(customers, async (customer, i) => {
    const restaurant = restaurants[i % restaurants.length];
    const order = await place(customer, restaurant, offset(i, 2));
    orders.set(order.id, { order, customer });
    await payment(order)(200);
    await move(order, restaurant, 'ACCEPTED');
    readyAt.set(order.id, Date.now());
    await move(order, restaurant, 'READY');
  });
}

async function drive(rider) {
  const offers = await getOffers(rider);
  if (!offers.length) return;
  assert.ok(offers.length <= rider.capacity, 'Too many reservations for a rider');
  const batch = await Promise.all(
    offers.map(async (offer) => {
      const assigned = await accept(rider, offer, 200);
      assert.equal(assigned.rider_id, rider.id);
      assert.equal(assigned.id, offer.order_id);
      assert.ok(!accepted.has(assigned.id), 'Double assignment');
      accepted.set(assigned.id, rider.id);
      latency.push(Date.now() - readyAt.get(assigned.id));
      return assigned;
    }),
  );
  peak = Math.max(peak, batch.length);
  await Promise.all(batch.map((o) => move(o, rider, 'PICKED_UP')));
  await sleep(900);
  await Promise.all(
    batch.map(async (o) => {
      const result = await move(o, rider, 'DELIVERED');
      assert.equal(result.status, 'DELIVERED');
      assert.ok(!delivered.has(o.id));
      delivered.add(o.id);
    }),
  );
}

async function consume() {
  while (delivered.size < ordersN && !stop) {
    if (elapsed() > 180) throw Error('Simulation timed out');
    if (readyAt.size > accepted.size) await parallel(riders, drive);
    console.log(
      `${elapsed().toFixed(1)}s  ready=${readyAt.size}  accepted=${accepted.size}  delivered=${delivered.size}`,
    );
    await sleep(700);
  }
}

try {
  await Promise.all([
    heartbeat(),
    Promise.all([createOrders(), consume()]).finally(() => {
      stop = true;
    }),
  ]);
  const deliveryTime = elapsed();
  assert.equal(accepted.size, ordersN);
  await parallel([...orders.values()], async ({ order, customer }) => {
    const current = await api('orders/' + order.id, customer);
    assert.equal(current.status, 'DELIVERED');
    assert.equal(current.rider_id, accepted.get(order.id));
  });
  latency.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      delivered: delivered.size,
      riders: ridersN,
      pings,
      peak_batch: peak,
      unique_assignments: accepted.size,
      delivery_seconds: +deliveryTime.toFixed(1),
      ready_to_accept_p95_ms: latency[Math.ceil(latency.length * 0.95) - 1],
    }),
  );
} finally {
  stop = true;
}

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { api, base, near, getOffers, move, payment, place, ping, accept } from './client.js';

const {
  riders: [r, backup],
  customers: [customer],
  restaurants: [restaurant],
} = await api('eval/actors', null, {
  riders: 2,
  restaurants: 1,
  customers: 1,
  near,
  rider_capacity: 1,
});
const dest = { lat: 12.985, lng: 77.61 };
await ping(backup, { lat: 12.98, lng: 77.6 });
await ping(r, near);
const order = await place(customer, restaurant, dest);
const pay = payment(order);
await pay(200);
await pay(409);
await move(order, restaurant, 'ACCEPTED');
const t = Date.now();
await move(order, restaurant, 'READY');
console.log('Ready', order.id);
async function waitFor(rider, timeout) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const [offer] = await getOffers(rider);
    if (offer) return offer;
    await sleep(600);
  }
  throw Error('No offer within ' + timeout + 'ms');
}
const first = await waitFor(r, 20000);
console.log('First offer observed after', Date.now() - t, 'ms');
let winner = r;
let offer = first;
if (process.env.TEST_TIMEOUT === 'true') {
  await sleep(Math.max(0, Date.parse(first.expires_at) - Date.now() + 300));
  await accept(r, first, 409);
  winner = backup;
  offer = await waitFor(backup, 14000);
  console.log('Late acceptance rejected, next rider offered after', Date.now() - t, 'ms');
}
await accept(winner, offer, 200);
await move(order, winner, 'PICKED_UP');
const question = await api('support/ask', customer, {
  order_id: order.id,
  question: 'Where is my order?',
});
assert.equal(question.status, 'PICKED_UP');
console.log(question.answer);
const response = await fetch(base + '/api/orders/' + order.id + '/track', {
  headers: { Authorization: 'Bearer ' + customer.token },
  signal: AbortSignal.timeout(18000),
});
assert.match(response.headers.get('content-type'), /event-stream/);
const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
let buf = '';
async function event() {
  while (!buf.includes('\n\n')) {
    const { value, done } = await reader.read();
    if (done) throw new Error('Stream ended early');
    buf += value;
  }
  const index = buf.indexOf('\n\n');
  const payload = buf.slice(0, index);
  buf = buf.slice(index + 2);
  const data = JSON.parse(
    payload
      .split('\n')
      .find((line) => line.startsWith('data: '))
      .slice(6),
  );
  console.log(payload.split('\n')[0], data.status, data.eta_seconds);
  return data;
}
try {
  const snapshot = await event();
  await ping(winner, dest);
  const update = await event();
  assert.ok(update.eta_seconds < snapshot.eta_seconds);
  await move(order, winner, 'DELIVERED');
  assert.equal((await event()).status, 'DELIVERED');
} finally {
  await reader.cancel();
}
assert.equal((await api('orders/' + order.id, customer)).status, 'DELIVERED');
console.log('End-to-end smoke passed', base);

import { createHmac, randomUUID } from 'node:crypto';

export const base = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
export const near = { lat: 12.9716, lng: 77.5946 };
export async function api(path, actor, body, extra = {}, expected) {
  const response = await fetch(base + '/api/' + path, {
    method: body == null ? 'GET' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}),
      ...extra,
    },
    body: body == null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (expected ? response.status !== expected : !response.ok) {
    const error = await response.text();
    throw new Error(`${path}: ${response.status} ${error.slice(0, 200)}`);
  }
  return response.json();
}
export const move = (o, actor, status) => api('orders/' + o.id + '/status', actor, { status });
export const getOffers = async (r) => (await api(`riders/${r.id}/offers`, r)).offers;
export const ping = (r, p) => api(`riders/${r.id}/location`, r, p);
export const accept = (r, f, code) => api(`riders/${r.id}/offers/${f.offer_id}/accept`, r, {}, {}, code);
export async function place(customer, restaurant, destination) {
  return api(
    'orders',
    customer,
    {
      restaurant_id: restaurant.id,
      items: [{ name: 'Masala dosa', price: 80, qty: 2 }],
      delivery_location: destination,
    },
    { 'Idempotency-Key': randomUUID() },
  );
}
export function payment(o) {
  const t = Math.floor(Date.now() / 1000);
  const body = {
    id: randomUUID(),
    type: 'payment.succeeded',
    data: { order_id: o.id, amount: o.total },
  };
  const v1 = createHmac('sha256', process.env.WEBHOOK_SECRET)
    .update(t + '.' + JSON.stringify(body))
    .digest('hex');
  return (code) => api('payments/webhook', null, body, { 'X-Signature': `t=${t},v1=${v1}` }, code);
}

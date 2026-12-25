import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { one, transaction } from './db.js';
import { check, owner } from './auth.js';
import { wake, signalSupply } from './dispatch.js';
import { normalizeOrder } from './schemas.js';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  }
  return value;
}

export function summary(o) {
  return {
    id: o.id,
    status: o.status,
    total: Number(o.total),
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    paid: !!o.paid_at,
    created_at: o.created_at,
    updated_at: o.updated_at,
  };
}

export async function createOrder(actor, key, body) {
  check(
    key?.trim() && key.length <= 200,
    400,
    'IDEMPOTENCY_KEY',
    'Idempotency-Key is required (max 200 characters).',
  );
  const { restaurant_id, items, total, dropoff } = normalizeOrder(body);
  const hash = createHash('sha256')
    .update(JSON.stringify(canonical(body)))
    .digest('hex');
  // ON CONFLICT waits for a concurrent writer. A second statement gets a fresh snapshot.
  const inserted = await one(
    `INSERT INTO orders(market,customer_id,restaurant_id,
      idempotency_key,fingerprint,items,total,pickup,dropoff)
    SELECT r.market,c.id,r.id,$3,$4,$5::jsonb,$6,r.home,
      coalesce(ST_SetSRID(ST_MakePoint($7,$8),4326)::geography,c.home)
    FROM actors r JOIN actors c ON c.market=r.market
    WHERE r.id=$1 AND r.role='restaurant' AND c.id=$2 AND c.role='customer'
    ON CONFLICT(customer_id,idempotency_key) DO NOTHING RETURNING *`,
    [restaurant_id, actor.id, key, hash, JSON.stringify(items), total, dropoff?.lng, dropoff?.lat],
  );
  if (inserted) return { data: summary(inserted), status: 201 };
  const existing = await one('SELECT * FROM orders WHERE customer_id=$1 AND idempotency_key=$2', [
    actor.id,
    key,
  ]);
  check(existing, 404, 'NOT_FOUND', 'Restaurant not found in this market.');
  check(existing.fingerprint === hash, 409, 'KEY_REUSED', 'This key belongs to a different request.');
  return { data: summary(existing), status: 200 };
}

export function verifySignature(raw, header, now = Date.now()) {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) throw new Error('Missing webhook configuration');
  const parsed = /^t=(\d{1,12}),\s*v1=([a-fA-F0-9]{64})$/.exec(header || '');
  check(
    parsed && Math.abs(Math.floor(now / 1000) - Number(parsed[1])) <= 300,
    401,
    'BAD_SIGNATURE',
    'Missing, malformed or stale payment signature.',
  );
  const mac = createHmac('sha256', secret)
    .update(parsed[1] + '.')
    .update(raw)
    .digest();
  check(
    timingSafeEqual(mac, Buffer.from(parsed[2], 'hex')),
    401,
    'BAD_SIGNATURE',
    'Invalid payment signature.',
  );
}

export async function pay({ id, data }) {
  return transaction(async (db) => {
    const order = await lockedOrder(db, data.order_id);
    check(!order.paid_at, 409, 'PAYMENT_REPLAY', 'Payment has already been applied.');
    check(order.status === 'PLACED', 409, 'INVALID_STATE', 'Order cannot be paid in this state.');
    check(
      Number(order.total) === data.amount,
      400,
      'AMOUNT_MISMATCH',
      'Payment amount must equal order total.',
    );
    const event = await one(
      `INSERT INTO payment_events(id,order_id,amount) VALUES ($1,$2,$3)
      ON CONFLICT DO NOTHING RETURNING id`,
      [id, order.id, data.amount],
      db,
    );
    check(event, 409, 'PAYMENT_REPLAY', 'Duplicate payment event.');
    return summary(
      await one(
        'UPDATE orders SET paid_at=now(), updated_at=now() WHERE id=$1 RETURNING *',
        [order.id],
        db,
      ),
    );
  });
}

async function lockedOrder(db, id) {
  const row = await one('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id], db);
  check(row, 404, 'NOT_FOUND', 'Order not found.');
  return row;
}

const next = { PLACED: 'ACCEPTED', ACCEPTED: 'READY', READY: 'PICKED_UP', PICKED_UP: 'DELIVERED' };

function authorizeTransition(actor, o, status) {
  if (status === 'CANCELLED') {
    if (actor.role === 'customer') {
      owner(actor, o.customer_id);
      check(
        ['PLACED', 'ACCEPTED'].includes(o.status),
        409,
        'INVALID_TRANSITION',
        'Customer cancellation closes at READY.',
      );
    } else {
      check(
        ['admin', 'restaurant'].includes(actor.role),
        403,
        'FORBIDDEN',
        'Only the customer, restaurant or admin can cancel.',
      );
      owner(actor, o.restaurant_id);
      check(
        ['PLACED', 'ACCEPTED', 'READY'].includes(o.status),
        409,
        'INVALID_TRANSITION',
        'Cannot cancel this order.',
      );
    }
    return;
  }
  if (status === 'PICKED_UP' || status === 'DELIVERED') {
    check(o.rider_id, 409, 'UNASSIGNED', 'A rider must accept the offer before pickup.');
    owner(actor, o.rider_id);
  } else owner(actor, o.restaurant_id);
  check(next[o.status] === status, 409, 'INVALID_TRANSITION', `Cannot change ${o.status} to ${status}.`);
  check(o.paid_at, 409, 'PAYMENT_REQUIRED', 'Payment must succeed before acceptance.');
}

export async function transition(actor, id, status) {
  const order = await transaction(async (db) => {
    const o = await lockedOrder(db, id);
    authorizeTransition(actor, o, status);
    const updated = await one(
      `UPDATE orders SET status=$2, updated_at=clock_timestamp(),
      ready_at=CASE WHEN $2='READY' THEN clock_timestamp() ELSE ready_at END WHERE id=$1 RETURNING *`,
      [id, status],
      db,
    );
    if (status === 'READY') {
      await db.query('INSERT INTO dispatch_jobs(order_id,market) VALUES ($1,$2)', [id, o.market]);
    } else if (['DELIVERED', 'CANCELLED'].includes(status)) {
      await db.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [id]);
      if (status === 'CANCELLED') {
        await db.query(
          "UPDATE offers SET state='CANCELLED' WHERE order_id=$1 AND state IN ('OPEN','ACCEPTED')",
          [id],
        );
      }
      await db.query('UPDATE slots SET order_id=NULL WHERE order_id=$1', [id]);
    }
    return updated;
  });
  if (status === 'READY') await wake(id);
  if (['DELIVERED', 'CANCELLED'].includes(status)) await signalSupply(order.market);
  return summary(order);
}

export async function accept(actor, offerId) {
  const result = await transaction(async (db) => {
    const ref = await one(
      'SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2',
      [offerId, actor.id],
      db,
    );
    check(ref, 404, 'NOT_FOUND', 'Offer not found.');
    const order = await lockedOrder(db, ref.order_id);
    // Test the database wall clock after obtaining the order lock (not transaction start).
    const won = await one(
      `UPDATE offers f SET state='ACCEPTED'
      FROM slots s, positions p WHERE f.id=$1 AND f.state='OPEN'
        AND s.order_id=f.order_id AND s.rider_id=f.rider_id AND p.rider_id=f.rider_id
        AND f.expires_at>clock_timestamp() AND p.seen_at>clock_timestamp()-interval '60 seconds'
      RETURNING f.id`,
      [offerId],
      db,
    );
    check(
      won && order.status === 'READY' && !order.rider_id,
      409,
      'OFFER_UNAVAILABLE',
      'Offer expired, already taken, cancelled or rider offline.',
    );
    await db.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [order.id]);
    return one(
      'UPDATE orders SET rider_id=$2,updated_at=clock_timestamp() WHERE id=$1 RETURNING *',
      [order.id, actor.id],
      db,
    );
  });
  return { ...summary(result), order_id: result.id, offer_id: offerId };
}

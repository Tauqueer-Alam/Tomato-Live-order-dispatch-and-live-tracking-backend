import { streamSSE } from 'hono/streaming';
import { check } from './auth.js';
import { one } from './db.js';
import { summary } from './orders.js';

export const terminal = (status) => ['DELIVERED', 'CANCELLED'].includes(status);

export function estimate(row) {
  if (terminal(row.status)) return row.status === 'DELIVERED' ? 0 : null;
  if (!row.online) return null;
  // A straight-line estimate with a road multiplier, 20 km/h and 90s per handoff.
  const seconds = (meters) => (meters * 1.25 * 3.6) / 20;
  return Math.ceil(
    row.status === 'PICKED_UP'
      ? seconds(row.remaining_m) + 90
      : seconds(row.to_pickup_m + row.trip_m) + 180,
  );
}

export async function snapshot(actor, id, after = null) {
  const row = await one(
    `SELECT o.*,
    p.seen_at, ST_X(p.point::geometry) AS lng,ST_Y(p.point::geometry) AS lat,
    p.seen_at > now()-interval '60 seconds' AS online,
    ST_Distance(p.point,o.pickup) AS to_pickup_m,
    ST_Distance(p.point,o.dropoff) AS remaining_m,
    ST_Distance(o.pickup,o.dropoff) AS trip_m,
    (SELECT max(seq)::text FROM order_events WHERE order_id=o.id) AS seq,
    (SELECT json_agg(json_build_object('id',seq::text,'status',status,'paid',paid,
      'rider_id',rider_id,'at',at) ORDER BY seq) FROM order_events
      WHERE order_id=o.id AND seq>$2::bigint) AS changes
    FROM orders o LEFT JOIN positions p ON p.rider_id=o.rider_id
      AND o.status IN ('READY','PICKED_UP')
    WHERE o.id=$1`,
    [id, after],
  );
  check(row, 404, 'NOT_FOUND', 'Order not found.');
  check(
    actor.role === 'admin' || row[actor.role + '_id'] === actor.id,
    403,
    'FORBIDDEN',
    'This order belongs to another actor.',
  );
  const eta = estimate(row);
  const live = !!row.online;
  return {
    ...summary(row),
    order_id: id,
    online: live,
    location: live ? { lat: row.lat, lng: row.lng, seen_at: row.seen_at } : null,
    last_seen_at: row.seen_at,
    eta_seconds: eta,
    eta: eta == null ? null : new Date(Date.now() + eta * 1000).toISOString(),
    seq: row.seq,
    changes: row.changes ?? [],
  };
}

export async function track(c, actor, id) {
  const cursor = c.req.header('Last-Event-ID');
  check(!cursor || /^\d{1,18}$/.test(cursor), 400, 'INVALID_CURSOR', 'Expected a numeric event ID.');
  let current = await snapshot(actor, id, cursor || null);
  c.header('Cache-Control', 'no-cache, no-store, no-transform');
  c.header('X-Accel-Buffering', 'no');
  return streamSSE(c, async (stream) => {
    const started = Date.now();
    let last = started;
    const emit = (event, s) => stream.writeSSE({ event, id: s.seq, data: JSON.stringify(s) });
    await emit('snapshot', current);
    while (!stream.aborted && !terminal(current.status) && Date.now() - started < 260000) {
      await stream.sleep(1000);
      if (stream.aborted) break;
      const fresh = await snapshot(actor, id, current.seq);
      if (
        fresh.seq !== current.seq ||
        fresh.online !== current.online ||
        Number(fresh.last_seen_at) !== Number(current.last_seen_at)
      ) {
        await emit(fresh.seq !== current.seq ? 'status' : 'location', fresh);
        last = Date.now();
      } else if (Date.now() - last >= 15000) {
        await stream.write(': keep-alive\n\n');
        last = Date.now();
      }
      current = fresh;
    }
  });
}

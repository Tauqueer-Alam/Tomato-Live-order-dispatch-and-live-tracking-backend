import { pool, one } from './db.js';
import { signalSupply } from './dispatch.js';

export async function ping(actor, point) {
  const row = await one(
    `INSERT INTO positions (rider_id,point,seen_at)
    VALUES ($1,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,clock_timestamp())
    ON CONFLICT (rider_id) DO UPDATE SET point=excluded.point,seen_at=clock_timestamp()
    RETURNING seen_at,
      EXISTS(SELECT 1 FROM dispatch_jobs WHERE market=$4 AND
        (due_at<now()-interval '3 seconds' OR
          (waiting AND misses>0 AND EXISTS(
            SELECT 1 FROM slots WHERE rider_id=$1 AND order_id IS NULL
          )))) AS pending`,
    [actor.id, point.lng, point.lat, actor.market],
  );
  if (row.pending) await signalSupply(actor.market);
  return { rider_id: actor.id, ...point, online: true, seen_at: row.seen_at };
}

export async function inbox(actor) {
  const { rows } = await pool.query(
    `SELECT f.id AS offer_id,f.order_id,f.expires_at
    FROM offers f JOIN positions p USING (rider_id)
    WHERE f.rider_id=$1 AND f.state='OPEN' AND f.expires_at>clock_timestamp()
      AND p.seen_at>clock_timestamp()-interval '60 seconds'
    ORDER BY f.expires_at`,
    [actor.id],
  );
  return { offers: rows };
}

// Same-restaurant pickups share a stop. Choose the nearest destination first.
export async function route(actor) {
  const { rows } = await pool.query(
    `SELECT o.id,o.status,o.restaurant_id,
    ST_Y(o.pickup::geometry) plat,ST_X(o.pickup::geometry) plng,
    ST_Y(o.dropoff::geometry) lat,ST_X(o.dropoff::geometry) lng
    FROM orders o JOIN positions p USING(rider_id)
    WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')
    ORDER BY p.point <-> o.pickup, o.pickup <-> o.dropoff,o.id`,
    [actor.id],
  );
  const pickups = new Map();
  for (const row of rows.filter((r) => r.status === 'READY')) {
    if (!pickups.has(row.restaurant_id))
      pickups.set(row.restaurant_id, {
        type: 'PICKUP',
        lat: row.plat,
        lng: row.plng,
        order_ids: [],
      });
    pickups.get(row.restaurant_id).order_ids.push(row.id);
  }
  return {
    stops: [
      ...pickups.values(),
      ...rows.map((r) => ({ type: 'DROPOFF', lat: r.lat, lng: r.lng, order_ids: [r.id] })),
    ],
  };
}

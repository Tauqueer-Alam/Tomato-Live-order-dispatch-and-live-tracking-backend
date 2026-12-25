import { send } from '@vercel/queue';
import { waitUntil } from '@vercel/functions';
import { setTimeout as sleep } from 'node:timers/promises';
import { one, pool } from './db.js';

export const topic = 'tomato-dispatch';
const managed = process.env.VERCEL_ENV === 'production' || process.env.USE_VERCEL_QUEUE === 'true';

function publish(orderId, delaySeconds, key) {
  return send(topic, { orderId }, { delaySeconds, idempotencyKey: key, retentionSeconds: 3600 });
}

// Call only after COMMIT. A missed signal can be recovered from dispatch_jobs.
export async function wake(orderId) {
  if (!managed || !orderId) return;
  const key = `wake-${orderId}-${Math.floor(Date.now() / 1000)}`;
  try {
    await publish(orderId, 0, key);
  } catch (error) {
    console.error('Queue publish failed', error.message);
    waitUntil(
      (async () => {
        for (const ms of [250, 1000, 3000]) {
          await sleep(ms);
          try {
            return await publish(orderId, 0, key);
          } catch {
            /* durable row remains */
          }
        }
      })(),
    );
  }
}

export async function dispatch(orderId) {
  const { due, delay, sleeping } = await one(
    `
    WITH result AS MATERIALIZED (SELECT dispatch_one($1) AS due)
    SELECT due, ceil(extract(epoch FROM due - clock_timestamp()))::int AS delay,
      due > clock_timestamp() + interval '60 seconds' AS sleeping FROM result`,
    [orderId],
  );
  // An idle market can sleep after several minutes. An incoming ping re-arms it.
  if (managed && due && !sleeping) {
    await publish(orderId, Math.max(1, delay), `timer-${orderId}-${due.getTime()}`);
  }
  return due;
}

export async function drain(limit = 24) {
  const { rows } = await pool.query(
    `SELECT order_id FROM dispatch_jobs
    WHERE due_at <= now() ORDER BY due_at LIMIT $1`,
    [limit],
  );
  await Promise.all(rows.map((row) => dispatch(row.order_id)));
  return rows.length;
}

// Pick a waiting job after fresh supply arrives, or rescue an overdue timer.
// Locking the queue row here never also takes an order lock.
export async function signalSupply(market) {
  const job = await one(
    `UPDATE dispatch_jobs SET due_at=clock_timestamp(),misses=0
    WHERE order_id=(
      SELECT order_id FROM dispatch_jobs WHERE market=$1
      AND ((waiting AND misses>0) OR due_at < now()-interval '3 seconds')
      ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED
    ) RETURNING order_id`,
    [market],
  );
  if (job) await wake(job.order_id);
}

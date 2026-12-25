import { SignJWT, jwtVerify } from 'jose';
import { randomUUID } from 'node:crypto';
import { one, pool } from './db.js';

export class Problem extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

export function check(condition, status, code, message) {
  if (!condition) throw new Problem(status, code, message);
}

function key() {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) throw new Error('Configure a random JWT_SECRET');
  return new TextEncoder().encode(secret);
}

export async function sign({ id, role, market }) {
  return new SignJWT({ role, market })
    .setSubject(id)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('tomato')
    .setAudience('tomato-api')
    .setIssuedAt()
    .setExpirationTime('24h')
    .sign(key());
}

export async function authenticate(c, roles) {
  const match = /^Bearer ([^ ]+)$/i.exec(c.req.header('Authorization') || '');
  check(match, 401, 'UNAUTHORIZED', 'A bearer token is required.');
  const secret = key();
  const verified = await jwtVerify(match[1], secret, {
    issuer: 'tomato',
    audience: 'tomato-api',
    algorithms: ['HS256'],
    requiredClaims: ['sub', 'exp', 'role', 'market'],
  }).catch(() => null);
  check(verified, 401, 'UNAUTHORIZED', 'Invalid or expired token.');
  const { role, sub: id, market } = verified.payload;
  check(roles.includes(role), 403, 'FORBIDDEN', 'Role cannot perform this action.');
  return { id, role, market };
}

export function owner(actor, id) {
  check(
    actor.role === 'admin' || actor.id === id,
    403,
    'FORBIDDEN',
    'Actor does not own this resource.',
  );
}

// One fixed-size row per rate limit key, shared by all instances.
export async function rateLimit(key, max) {
  const row = await one(
    `INSERT INTO rate_limits AS l VALUES
      ($1, floor(extract(epoch FROM now()) / 60), 1)
    ON CONFLICT(key) DO UPDATE SET bucket=excluded.bucket,
      hits=CASE WHEN l.bucket=excluded.bucket THEN l.hits+1 ELSE 1 END
    RETURNING hits`,
    [key],
  );
  check(row.hits <= max, 429, 'RATE_LIMITED', 'Request limit reached. Retry next minute.');
}

export async function provision(
  { riders, restaurants, customers, near, rider_capacity },
  market = randomUUID(),
) {
  const { rows } = await pool.query(
    `WITH created AS (
    INSERT INTO actors(market,role,home,capacity)
    SELECT $1,role,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,
      CASE WHEN role='rider' THEN $4::int ELSE 0 END
    FROM (VALUES ('rider',$5::int),('restaurant',$6::int),('customer',$7::int)) v(role,n)
    CROSS JOIN LATERAL generate_series(1,n)
    RETURNING *
  ), seeded AS (
    INSERT INTO positions(rider_id,point) SELECT id,home FROM created WHERE role='rider'
  ), capacity_rows AS (
    INSERT INTO slots(rider_id,slot_no)
      SELECT id,k FROM created CROSS JOIN LATERAL generate_series(1,capacity) k
  ) SELECT id,market,role,capacity FROM created`,
    [market, near.lng, near.lat, rider_capacity, riders, restaurants, customers],
  );
  const result = { riders: [], restaurants: [], customers: [] };
  for (const actor of rows) {
    const entry = { id: actor.id, token: await sign(actor) };
    if (actor.role === 'rider') entry.capacity = actor.capacity;
    result[actor.role + 's'].push(entry);
  }
  return result;
}

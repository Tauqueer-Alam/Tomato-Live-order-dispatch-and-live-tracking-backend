import { Hono } from 'hono';
import { swaggerUI } from '@hono/swagger-ui';
import { z } from 'zod';
import { one } from './db.js';
import { authenticate, owner, check, Problem, rateLimit, provision } from './auth.js';
import * as schema from './schemas.js';
import { createOrder, pay, verifySignature, transition, accept } from './orders.js';
import { inbox, ping, route } from './riders.js';
import { track, snapshot } from './tracking.js';
import { ask } from './support.js';

export const app = new Hono({ strict: false });
const paths = {};
const spec = {
  openapi: '3.1.0',
  info: {
    title: 'Tomato Live',
    version: '1.0.0',
    description:
      'Dispatch, payments and live delivery. Use the evaluation endpoint first. Authorize with the returned JWT for each role. Amounts are in the same units throughout.',
  },
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Problem: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'array', items: { type: 'object' } },
            },
          },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: { type: 'string' },
          total: { type: 'number' },
          rider_id: { type: ['string', 'null'] },
          paid: { type: 'boolean' },
        },
      },
    },
  },
  paths,
};
const json = (schema) => ({ 'application/json': { schema } });
const orderResponse = { $ref: '#/components/schemas/Order' };
const output = (model) => {
  const { $schema, ...definition } = z.toJSONSchema(model);
  return definition;
};
const token = z.object({ id: schema.uuid, token: z.string() });
const actorResponse = output(
  z.object({
    riders: z.array(token.extend({ capacity: z.int() })),
    restaurants: z.array(token),
    customers: z.array(token),
  }),
);
const offersResponse = output(
  z.object({
    offers: z.array(
      z.object({ offer_id: schema.uuid, order_id: schema.uuid, expires_at: z.iso.datetime() }),
    ),
  }),
);
const liveFields = {
  order_id: schema.uuid,
  location: schema.coordinates.extend({ seen_at: z.iso.datetime() }).nullable(),
  eta_seconds: z.int().nullable(),
};
const snapshotResponse = {
  allOf: [
    orderResponse,
    output(
      z.looseObject({
        ...liveFields,
        online: z.boolean(),
        eta: z.iso.datetime().nullable(),
        seq: z.string(),
        changes: z.array(z.looseObject({ status: z.string() })),
      }),
    ),
  ],
};
const supportResponse = output(
  z.object({
    ...liveFields,
    status: z.string(),
    answer: z.string(),
    intent: z.enum(['tracking', 'delay']),
    delay_reason: z.string(),
    tool_calls: z.array(z.object({ name: z.string(), order_id: schema.uuid })),
  }),
);
const docs = swaggerUI({ url: '/openapi.json', deepLinking: true, defaultModelsExpandDepth: -1 });
app.get('/docs', docs);
app.get('/openapi.json', (c) => c.json(spec));
app.get('/health', async (c) => {
  await one('SELECT 1 FROM dispatch_jobs LIMIT 1');
  return c.json({ status: 'ok', service: 'tomato-live' });
});
app.onError((error, c) => {
  if (error instanceof Problem) {
    const { status, code, message, details } = error;
    return c.json({ error: { code, message, details } }, status);
  }
  console.error('API failure', error.code, error.message);
  return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Request failed. Please retry.' } }, 500);
});
app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'Endpoint not found.' } }, 404));

async function readBody(c, signed) {
  const limit = 65536;
  const chunks = [];
  let length = 0;
  for await (const chunk of c.req.raw.body ?? []) {
    length += chunk.length;
    check(length <= limit, 413, 'BODY_TOO_LARGE', 'Maximum request body is 64 KiB.');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  if (signed) verifySignature(raw, c.req.header('X-Signature'));
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Problem(400, 'INVALID_JSON', 'Expected a valid JSON body.');
  }
}

// The validator, security declarations and paths below also drive OpenAPI.
function endpoint(method, path, summary, options, handler) {
  const { roles, body, example, header, signed, response, stream, created } = options;
  const url = '/api/' + path;
  const parameters = [...url.matchAll(/:(\w+)/g)].map(([, name]) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string', format: 'uuid' },
  }));
  if (header)
    parameters.push({ name: header, in: 'header', required: true, schema: { type: 'string' } });
  if (stream)
    parameters.push({
      name: 'Last-Event-ID',
      in: 'header',
      required: false,
      schema: { type: 'string' },
    });
  const op = {
    summary,
    tags: [path.split('/')[0]],
    parameters,
    security: roles ? [{ bearerAuth: [] }] : [],
    description: [roles && 'Allowed roles — ' + roles.join(', '), options.description]
      .filter(Boolean)
      .join('. '),
    responses: {
      200: {
        description: 'Success',
        content: stream
          ? { 'text/event-stream': { schema: { type: 'string' } } }
          : json(response ?? { type: 'object' }),
      },
      default: { description: 'Request error', content: json({ $ref: '#/components/schemas/Problem' }) },
    },
  };
  if (created) op.responses[201] = { description: 'Created', content: json(response) };
  if (body) {
    const { $schema, ...definition } = z.toJSONSchema(body, { io: 'input' });
    op.requestBody = {
      required: true,
      content: { 'application/json': { schema: definition, example } },
    };
  }
  const key = url.replace(/:(\w+)/g, '{$1}');
  paths[key] ??= {};
  paths[key][method] = op;
  app[method](url, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const actor = roles ? await authenticate(c, roles) : null;
    const params = c.req.param();
    for (const id of Object.values(params)) schema.validate(schema.uuid, id);
    if (actor?.role === 'rider' && path.startsWith('riders/')) owner(actor, params.id);
    const input = body ? schema.validate(body, await readBody(c, signed)) : null;
    const result = await handler({ c, actor, input, ...params });
    if (stream) return result;
    if (created) return c.json(result.data, result.status);
    return c.json(result);
  });
}

const all = ['customer', 'restaurant', 'rider', 'admin'];
const evalExample = {
  riders: 2,
  restaurants: 1,
  customers: 1,
  near: { lat: 12.9716, lng: 77.5946 },
  rider_capacity: 2,
};
const idExample = '00000000-0000-4000-8000-000000000001';
endpoint(
  'post',
  'eval/actors',
  'Create isolated evaluation actors',
  {
    body: schema.actors,
    example: evalExample,
    response: actorResponse,
    description: 'Enabled only with ENABLE_EVAL=true. Initial rider pings are at near.',
  },
  async ({ c, input }) => {
    check(process.env.ENABLE_EVAL === 'true', 404, 'NOT_FOUND', 'Evaluation disabled.');
    const ip =
      c.req.header('x-vercel-forwarded-for') || c.env?.incoming?.socket?.remoteAddress || 'local';
    await rateLimit('eval:' + ip, 60);
    return provision(input);
  },
);
endpoint(
  'post',
  'admin/actors',
  'Provision actors in the admin market',
  {
    roles: ['admin'],
    body: schema.actors,
    example: evalExample,
    response: actorResponse,
  },
  ({ actor, input }) => provision(input, actor.market),
);
endpoint(
  'post',
  'orders',
  'Place an order or replay an identical request',
  {
    roles: ['customer'],
    body: schema.orderInput,
    header: 'Idempotency-Key',
    response: orderResponse,
    created: true,
    example: {
      restaurant_id: idExample,
      items: [{ name: 'Dosa', quantity: 2, unit_price: 80 }],
      delivery_location: { lat: 12.975, lng: 77.61 },
    },
  },
  ({ actor, c, input }) => createOrder(actor, c.req.header('Idempotency-Key'), input),
);
endpoint(
  'post',
  'orders/:id/status',
  'Advance the order or cancel before pickup',
  {
    roles: all,
    body: schema.status,
    example: { status: 'ACCEPTED' },
    response: orderResponse,
    description:
      'Restaurant accepts after payment and marks READY. The assigned rider records PICKED_UP and DELIVERED. Customer cancellation closes at READY. Restaurant cancellation closes at pickup.',
  },
  ({ actor, id, input }) => transition(actor, id, input.status),
);
endpoint(
  'get',
  'orders/:id',
  'Read order status, last position and ETA',
  {
    roles: all,
    response: snapshotResponse,
  },
  ({ actor, id }) => snapshot(actor, id),
);
endpoint(
  'get',
  'orders/:id/track',
  'Subscribe to snapshot, status and location events',
  {
    roles: ['customer', 'admin'],
    stream: true,
    description:
      'Use a streaming client. Events snapshot, status and location have the same fields as GET order. Reconnect with Last-Event-ID for missed transitions.',
  },
  ({ c, actor, id }) => track(c, actor, id),
);
endpoint(
  'post',
  'riders/:id/location',
  'Record a server-timestamped ping',
  {
    roles: ['rider'],
    body: schema.coordinates,
    example: evalExample.near,
    response: output(
      schema.coordinates.extend({
        rider_id: schema.uuid,
        online: z.boolean(),
        seen_at: z.iso.datetime(),
      }),
    ),
  },
  ({ actor, input }) => ping(actor, input),
);
endpoint(
  'get',
  'riders/:id/offers',
  'List unexpired offers',
  { roles: ['rider'], response: offersResponse },
  ({ actor }) => inbox(actor),
);
endpoint(
  'post',
  'riders/:id/offers/:offerId/accept',
  'Accept within 30 seconds',
  {
    roles: ['rider'],
    response: orderResponse,
  },
  ({ actor, offerId }) => accept(actor, offerId),
);
endpoint(
  'get',
  'riders/:id/route',
  'Get grouped pickups and ordered stops',
  {
    roles: ['rider'],
    response: output(
      z.object({
        stops: z.array(
          schema.coordinates.extend({
            type: z.enum(['PICKUP', 'DROPOFF']),
            order_ids: z.array(schema.uuid),
          }),
        ),
      }),
    ),
  },
  ({ actor }) => route(actor),
);
endpoint(
  'post',
  'payments/webhook',
  'Confirm payment with a signed event',
  {
    body: schema.payment,
    signed: true,
    header: 'X-Signature',
    response: orderResponse,
    description:
      't=<seconds>,v1=<HMAC-SHA256 in hex of timestamp + "." + exact body bytes>. Five-minute tolerance.',
    example: { id: 'evt_1', type: 'payment.succeeded', data: { order_id: idExample, amount: 160 } },
  },
  ({ input }) => pay(input),
);
endpoint(
  'post',
  'support/ask',
  'Track an order or classify the delay from its history',
  {
    roles: ['customer', 'admin'],
    body: schema.question,
    response: supportResponse,
    example: { order_id: idExample, question: 'Why is my order late?' },
  },
  async ({ actor, input }) => {
    await rateLimit('support:' + actor.id, 60);
    return ask(actor, input);
  },
);

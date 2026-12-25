import { z } from 'zod';
import { Problem, check } from './auth.js';

export const uuid = z.uuid();
export const coordinates = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});
const count = z.int().min(0).max(500);
export const actors = z.object({
  riders: count,
  restaurants: count,
  customers: count,
  near: coordinates,
  rider_capacity: z.int().min(1).max(10).default(2),
});
const money = z.number().positive().max(99999999.99).multipleOf(0.01);
const item = z
  .object({
    name: z.string().trim().min(1).max(150).optional(),
    item_id: z.union([z.string().max(100), z.int()]).optional(),
    quantity: z.int().min(1).max(1000).optional(),
    qty: z.int().min(1).max(1000).optional(),
    unit_price: money.optional(),
    price: money.optional(),
  })
  .passthrough();
export const orderInput = z.object({
  restaurant_id: uuid,
  items: z.array(item).min(1).max(100).optional(),
  total: money.optional(),
  amount: money.optional(),
  delivery_location: coordinates.optional(),
  dropoff: coordinates.optional(),
  delivery_address: z.union([coordinates, z.string().min(1).max(500)]).optional(),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
});
export const status = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});
export const payment = z.object({
  id: z.string().trim().min(1).max(200),
  type: z.literal('payment.succeeded'),
  data: z.object({ order_id: uuid, amount: money }),
});
export const question = z.object({
  order_id: uuid,
  question: z.string().trim().min(1).max(500).optional(),
  message: z.string().trim().min(1).max(500).optional(),
});

export function validate(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new Problem(
      400,
      'INVALID_INPUT',
      'Invalid request.',
      parsed.error.issues.map(({ path, message }) => ({ field: path.join('.'), message })),
    );
  return parsed.data;
}

export function normalizeOrder(input) {
  const items = input.items ?? [];
  const priced = items.length && items.every((i) => (i.unit_price ?? i.price) != null);
  const subtotal = priced
    ? items.reduce(
        (sum, i) => sum + Math.round((i.unit_price ?? i.price) * 100) * (i.quantity ?? i.qty ?? 1),
        0,
      ) / 100
    : null;
  const total = input.total ?? input.amount ?? subtotal;
  check(
    total && total <= 99999999.99,
    400,
    'INVALID_TOTAL',
    'Provide a positive total or priced items.',
  );
  check(!subtotal || subtotal === total, 400, 'INVALID_TOTAL', 'Total does not match the line items.');
  let dropoff = input.delivery_location ?? input.dropoff;
  if (!dropoff && typeof input.delivery_address === 'object') dropoff = input.delivery_address;
  if (input.delivery_lat != null || input.delivery_lng != null) {
    dropoff = validate(coordinates, { lat: input.delivery_lat, lng: input.delivery_lng });
  }
  return { restaurant_id: input.restaurant_id, items, total, dropoff };
}

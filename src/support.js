import { check } from './auth.js';
import { one } from './db.js';
import { snapshot, terminal } from './tracking.js';

// Multinomial naive Bayes selects an allowlisted tool plan. No external model
// receives addresses, and user text never supplies the status or tool arguments.
const examples = {
  tracking: [
    'where is my order',
    'where is the rider',
    'where is my food now',
    'how far away is my delivery',
    'when will my food arrive',
    'track my order eta',
    'show delivery progress location',
    'order update status',
    'has it been delivered',
  ],
  delay: [
    'why is my order late',
    'why is it late',
    'why is my delivery delayed',
    'why so slow',
    'what is the delay',
    'reason for delay',
    'taking too long',
    'still waiting for food',
    'the rider is late',
    'what happened stuck',
  ],
};
const words = (text) => text.toLowerCase().match(/[a-z]+/g) ?? [];
const vocabulary = new Set(Object.values(examples).flat().flatMap(words));
const models = Object.entries(examples).map(([intent, phrases]) => {
  const samples = phrases.flatMap(words);
  const counts = new Map();
  for (const w of samples) counts.set(w, (counts.get(w) || 0) + 1);
  return { intent, counts, size: samples.length + vocabulary.size };
});

export function classify(text) {
  const features = words(text).filter((w) => vocabulary.has(w));
  const scores = models.map(({ intent, counts, size }) => ({
    intent,
    score: features.reduce((n, w) => n + Math.log(((counts.get(w) || 0) + 1) / size), 0),
  }));
  return scores.sort((a, b) => b.score - a.score)[0].intent;
}

const tools = {
  get_order: snapshot,
  async dispatch_history(_actor, id) {
    return one(
      `SELECT count(*) FILTER(WHERE state='EXPIRED' OR
        (state='OPEN' AND expires_at<=now()))::int AS expired,
      bool_or(state='OPEN' AND expires_at>now()) AS pending
      FROM offers WHERE order_id=$1`,
      [id],
    );
  },
};

export function reason(order, history) {
  if (terminal(order.status)) return ['CLOSED', 'The order is closed.'];
  if (!order.paid) return ['AWAITING_PAYMENT', 'Payment has not been confirmed.'];
  if (order.status === 'PLACED')
    return ['RESTAURANT_CONFIRMATION', 'The restaurant has not accepted the order yet.'];
  if (order.status === 'ACCEPTED')
    return ['PREPARATION', 'The restaurant has not marked the food ready.'];
  if (order.rider_id && !order.online) return ['RIDER_OFFLINE', 'There is no recent rider location.'];
  if (order.status === 'PICKED_UP')
    return ['IN_TRANSIT', 'Pickup is recorded. There is no confirmed cause for a delay.'];
  if (order.rider_id) return ['AWAITING_PICKUP', 'A rider is assigned. Pickup has not been recorded.'];
  if (history.pending) return ['OFFER_PENDING', 'Dispatch is waiting for an offer response.'];
  if (history.expired)
    return ['OFFER_TIMEOUT', `${history.expired} rider offer(s) expired without acceptance.`];
  return ['AWAITING_RIDER', 'The food is ready and no rider has accepted yet.'];
}

export async function ask(actor, body) {
  const text = body.question || body.message;
  check(text, 400, 'INVALID_INPUT', 'Provide a question.');
  const intent = classify(text);
  const calls = [];
  async function call(name) {
    const result = await tools[name](actor, body.order_id);
    calls.push({ name, order_id: body.order_id });
    return result;
  }
  const order = await call('get_order'); // ownership before any other tool
  const history =
    intent === 'delay' || (order.status === 'READY' && !order.rider_id)
      ? await call('dispatch_history')
      : {};
  const [delay_reason, detail] = reason(order, history);
  let answer = `Your order is ${order.status}. ${detail}`;
  if (order.location) {
    answer += ` The rider's last reported position was ${order.location.lat.toFixed(5)}, ${order.location.lng.toFixed(5)}. Estimated arrival in ${Math.ceil(order.eta_seconds / 60)} min.`;
  }
  return {
    order_id: order.id,
    status: order.status,
    answer,
    intent,
    delay_reason,
    eta_seconds: order.eta_seconds,
    location: order.location,
    tool_calls: calls,
  };
}

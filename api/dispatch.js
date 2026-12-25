import { QueueClient } from '@vercel/queue';
import { dispatch } from '../src/dispatch.js';

const queue = new QueueClient();
export default queue.handleNodeCallback(async ({ orderId }) => {
  await dispatch(orderId);
});

import { setTimeout as sleep } from 'node:timers/promises';
import { drain } from '../src/dispatch.js';
import { pool } from '../src/db.js';

let running = true;
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => {
    running = false;
  });
console.log('Tomato dispatch worker started');
while (running) {
  try {
    if ((await drain()) < 24) await sleep(250);
  } catch (error) {
    console.error('Worker retry', error.message);
    await sleep(1000);
  }
}
await pool.end();

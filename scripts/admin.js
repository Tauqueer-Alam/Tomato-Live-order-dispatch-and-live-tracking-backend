import { randomUUID } from 'node:crypto';
import { sign } from '../src/auth.js';

// Offline bootstrap only. No API can issue an administrator credential.
console.log(await sign({ id: randomUUID(), role: 'admin', market: randomUUID() }));

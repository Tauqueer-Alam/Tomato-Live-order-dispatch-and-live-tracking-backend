import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { app } from '../src/http.js';

app.get('/', serveStatic({ path: './public/index.html' }));
serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, (info) =>
  console.log(`Tomato Live running at http://localhost:${info.port}/docs`),
);

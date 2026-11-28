// AutoDM hosted mode as one Vercel function. vercel.json sends every path here.
//
// Serverless instances come and go and can run side by side, so nothing is kept in memory
// between requests: each request loads the store from MongoDB, saves before its response goes
// out, and webhook work finishes in waitUntil after Meta has its 200. Writes merge field by
// field (src/cloud/store.js), so two requests saving at once keep both changes.
import { createCloudApp } from '../src/cloud/app.js';
import { loadCloudConfig } from '../src/cloud/config.js';
import { mongoBackend } from '../src/cloud/store.js';
import { createLogger } from '../src/log.js';
import { safeEqual } from '../src/server.js';

// Vercel's waitUntil, read from the request context it puts on globalThis (what @vercel/functions
// does), so the app needs no extra package. Elsewhere, background work simply runs on.
const vercelWaitUntil = (p) => globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(p) ?? p;

async function setupFromEnv() {
  const config = loadCloudConfig(process.env);
  if (!config.mongoUri) {
    throw new Error('MONGODB_URI is required on Vercel: the JSON file store does not survive between requests.');
  }
  return { config, backend: await mongoBackend(config.mongoUri, config.mongoDb) };
}

/** Daily Vercel cron: refresh tokens that are a week old and drop expired duplicate-check entries. */
async function refresh(app, req, res, log) {
  const secret = process.env.CRON_SECRET || '';
  if (!secret || !safeEqual(req.headers.authorization || '', `Bearer ${secret}`)) {
    res.writeHead(401, { 'Content-Type': 'text/plain' });
    return res.end('unauthorized');
  }
  await app.engine.refreshTokens();
  app.store.compact();
  await app.store.flush();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, accounts: app.store.allAccounts().length }));
}

/** `setup` returns { config, backend }; tests pass their own, with a fake MongoDB. */
export function createVercelHandler({ setup = setupFromEnv, waitUntil = vercelWaitUntil, log = createLogger() } = {}) {
  let shared; // config and the MongoDB connection, reused while this instance stays warm
  return async function handler(req, res) {
    let ctx;
    try {
      ctx = await (shared ??= setup().catch((err) => {
        shared = undefined;
        throw err;
      }));
    } catch (err) {
      log.error(err.message);
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('AutoDM is starting up. Try again in a minute.');
    }

    const pending = [];
    const app = await createCloudApp({
      config: ctx.config,
      backend: ctx.backend,
      log,
      background: (p) => {
        pending.push(p);
        return p;
      },
    });

    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === `${ctx.config.basePath}/cron/refresh`) return refresh(app, req, res, log);

    // Save before the response goes out, so the next request, perhaps on another instance, sees it.
    const end = res.end.bind(res);
    res.end = (...args) => {
      app.store
        .flush()
        .catch((err) => log.error('Saving failed:', err))
        .finally(() => end(...args));
      return res;
    };

    await new Promise((resolve) => {
      res.once('finish', resolve);
      res.once('close', resolve);
      app.server.emit('request', req, res);
    });

    if (pending.length) {
      const work = Promise.allSettled(pending)
        .then(() => app.store.flush())
        .catch((err) => log.error('Saving after webhook failed:', err));
      // Registered with waitUntil and awaited: the response is already out, and either one alone
      // keeps the function alive until the replies are sent.
      waitUntil(work);
      await work;
    }
  };
}

export default createVercelHandler();

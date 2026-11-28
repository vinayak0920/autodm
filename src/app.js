// Wires everything together. Used by index.js and by the tests.
import crypto from 'node:crypto';
import { InstagramClient } from './instagram.js';
import { Store } from './store.js';
import { SendQueue } from './queue.js';
import { createHandler } from './handler.js';
import { createServer } from './server.js';

const DAY = 24 * 60 * 60 * 1000;
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

export function createApp({ config, rules, log, persist = true, retryDelayMs }) {
  let currentRules = rules;
  const store = new Store(persist ? config.dataDir : null, { log });

  // Prefer a token we refreshed ourselves, unless .env now holds a different token.
  const envHash = config.accessToken ? hash(config.accessToken) : '';
  const getToken = () => {
    const saved = store.getToken();
    return saved && saved.envHash === envHash ? saved.value : config.accessToken;
  };

  const ig = new InstagramClient({
    apiHost: config.apiHost,
    apiVersion: config.apiVersion,
    getToken,
    dryRun: config.dryRun,
    log,
    retryDelayMs,
  });
  const queue = new SendQueue({ maxPerHour: config.maxSendsPerHour, log });
  const self = {};
  const handlePayload = createHandler({ config, getRules: () => currentRules, ig, store, queue, log, self });
  const server = createServer({ config, onPayload: handlePayload, log });

  async function identify() {
    if (config.dryRun && !config.accessToken) return;
    try {
      const me = await ig.getMe();
      self.id = me.user_id ? String(me.user_id) : undefined;
      self.username = me.username;
      log.info(`Connected as @${me.username} (account id ${me.user_id})`);
    } catch (err) {
      log.warn(`Could not look up the connected account: ${err.message}. Check IG_ACCESS_TOKEN.`);
    }
  }

  async function refreshToken() {
    if (!config.autoRefreshToken || config.dryRun || !config.accessToken) return;
    try {
      const res = await ig.refreshToken(getToken());
      if (res?.access_token) {
        store.setToken({ value: res.access_token, envHash, refreshedAt: Date.now() });
        store.flush();
        const days = Math.round((res.expires_in || 0) / 86400);
        log.info(`Access token refreshed${days ? `; valid for ~${days} days` : ''}`);
      }
    } catch (err) {
      // Fails if the token is < 24h old; that's fine, we'll try again tomorrow.
      log.debug(`Token refresh skipped: ${err.message}`);
    }
  }

  const timers = [];
  return {
    server,
    store,
    ig,
    handlePayload,
    setRules: (r) => (currentRules = r),
    async start() {
      await new Promise((resolve) => server.listen(config.port, resolve));
      await identify();
      await refreshToken();
      timers.push(setInterval(refreshToken, DAY), setInterval(() => store.prune(), DAY));
      timers.forEach((t) => t.unref());
      return server.address().port;
    },
    async stop() {
      timers.forEach(clearInterval);
      store.flush();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

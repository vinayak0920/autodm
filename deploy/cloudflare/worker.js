// AutoDM on Cloudflare: one Container runs the Node app (src/cloud) and this Worker
// sends every request to it. A single named instance keeps duplicate protection and
// the per-account send queues in one place; state lives in MongoDB, so the
// container can sleep when idle and pick up where it left off.
import { DurableObject } from 'cloudflare:workers';

const PORT = 8080;
// Sleep after 30 idle minutes. A webhook or page view wakes it again in a few seconds.
const SLEEP_AFTER_MS = 30 * 60 * 1000;

// Settings handed to the app inside the container (see .env.cloud.example).
const PASS_THROUGH = [
  'PUBLIC_URL', 'BASE_PATH', 'AUTH_MODE', 'SSO_START_URL', 'MONGODB_DB', 'GITHUB_URL', 'LOG_LEVEL',
  'MAX_ACCOUNTS_PER_USER', 'MAX_RULES_PER_ACCOUNT', 'MAX_SENDS_PER_HOUR',
  // Secrets, set with `npx wrangler secret put NAME`
  'IG_APP_ID', 'IG_APP_SECRET', 'WEBHOOK_VERIFY_TOKEN', 'SESSION_SECRET', 'ENCRYPTION_KEY',
  'SSO_SECRET', 'ADMIN_PASSWORD', 'MONGODB_URI',
];

export class AutoDM extends DurableObject {
  async fetch(request) {
    this.starting ??= this.start().finally(() => (this.starting = undefined));
    await this.starting;
    const url = new URL(request.url);
    url.protocol = 'http:';
    url.host = 'container';
    return this.ctx.container.getTcpPort(PORT).fetch(new Request(url, request));
  }

  async start() {
    const container = this.ctx.container;
    if (!container.running) {
      const env = { PORT: String(PORT), AUTODM_MODE: 'cloud' };
      for (const key of PASS_THROUGH) if (this.env[key]) env[key] = String(this.env[key]);
      container.start({ image: container.images.base, instance: 'lite', enableInternet: true, env });
    }
    await container.setInactivityTimeout(SLEEP_AFTER_MS);
    const port = container.getTcpPort(PORT);
    for (let i = 0; i < 150; i++) {
      try {
        const res = await port.fetch('http://container/health');
        await res.body?.cancel();
        if (res.ok) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`AutoDM did not start on port ${PORT}`);
  }
}

export default {
  fetch(request, env) {
    return env.AUTODM.getByName('main').fetch(request);
  },
  // Daily cron (wrangler.jsonc "triggers"). The container refreshes Instagram tokens when it
  // starts and every 6 hours while awake, but it sleeps when idle. Waking it once a day means
  // an account with no comments for weeks still gets its 60-day token refreshed in time.
  scheduled(controller, env, ctx) {
    ctx.waitUntil(
      env.AUTODM.getByName('main')
        .fetch('http://container/health')
        .then((res) => res.body?.cancel()),
    );
  },
};

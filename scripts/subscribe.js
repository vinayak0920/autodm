#!/usr/bin/env node
// Subscribe your Instagram account to the webhook fields this bot uses, then show the current subscription.
//   node scripts/subscribe.js
import { loadDotEnv } from '../src/config.js';
import { InstagramClient } from '../src/instagram.js';

loadDotEnv();
const token = process.env.IG_ACCESS_TOKEN;
if (!token) {
  console.error('IG_ACCESS_TOKEN is not set (add it to .env).');
  process.exit(1);
}
const fields = process.env.SUBSCRIBE_FIELDS || 'comments,messages';
const ig = new InstagramClient({
  apiHost: process.env.GRAPH_API_HOST || 'https://graph.instagram.com',
  apiVersion: process.env.GRAPH_API_VERSION || 'v23.0',
  getToken: () => token,
  log: console,
});

try {
  const me = await ig.getMe();
  const id = process.env.IG_USER_ID || me.user_id;
  await ig.request('POST', `${id}/subscribed_apps`, { query: { subscribed_fields: fields } });
  const current = await ig.request('GET', `${id}/subscribed_apps`);
  console.log(`✅ @${me.username} (${id}) subscribed to: ${fields}`);
  console.log(JSON.stringify(current, null, 2));
} catch (err) {
  console.error(`Subscription failed: ${err.message}`);
  process.exit(1);
}

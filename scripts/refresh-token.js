#!/usr/bin/env node
// Manually refresh a long-lived Instagram token and print the new one.
// (The server already does this daily on its own; this is for when you want a fresh token for .env.)
import { loadDotEnv } from '../src/config.js';
import { InstagramClient } from '../src/instagram.js';

loadDotEnv();
const token = process.argv[2] || process.env.IG_ACCESS_TOKEN;
if (!token) {
  console.error('Usage: node scripts/refresh-token.js <token>   (or set IG_ACCESS_TOKEN in .env)');
  process.exit(1);
}

const ig = new InstagramClient({
  apiHost: process.env.GRAPH_API_HOST || 'https://graph.instagram.com',
  apiVersion: process.env.GRAPH_API_VERSION || 'v23.0',
  getToken: () => token,
  log: console,
});

try {
  const res = await ig.refreshToken(token);
  console.log(`New token (valid ~${Math.round(res.expires_in / 86400)} days):\n\n${res.access_token}\n`);
} catch (err) {
  console.error(`Refresh failed: ${err.message}\n(Tokens must be long-lived and at least 24 hours old to refresh.)`);
  process.exit(1);
}

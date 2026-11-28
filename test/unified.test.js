// Unified login (Facebook Login for Business with a configuration), the only login Meta offers
// apps created since late October 2026. Runs hosted mode against a fake graph.facebook.com.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createCloudApp } from '../src/cloud/app.js';
import { signToken } from '../src/cloud/security.js';
import { sign } from '../src/server.js';

const APP_SECRET = 'meta-app-secret';
const SSO = 'sso-shared-secret-for-tests';
const CONFIG_ID = '998877';
const IG_A = '17841400000000011';
const IG_B = '17841400000000022';
const FB_USER = '1000555';
const silent = { debug() {}, info() {}, warn() {}, error() {} };

let fake, fakeUrl, app, url, dir, cookie;
let calls = [];

before(async () => {
  fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      calls.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), auth: req.headers.authorization, body });
      const send = (obj, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const p = u.pathname;
      if (p === '/v23.0/oauth/access_token') {
        if (u.searchParams.get('code') !== 'good-code' || u.searchParams.get('client_secret') !== APP_SECRET) {
          return send({ error: { message: 'Invalid verification code', code: 100 } }, 400);
        }
        return send({ access_token: 'system-user-token', token_type: 'bearer' });
      }
      if (p === '/v23.0/debug_token') return send({ data: { user_id: FB_USER, is_valid: true } });
      if (p === '/v23.0/me/assigned_instagram_accounts') return send({ data: [{ id: IG_A, username: 'brand_a' }, { id: IG_B, username: 'brand_b' }] });
      if (p === `/v23.0/${IG_A}` || p === `/v23.0/${IG_B}`) {
        const id = p.split('/').pop();
        return send({ id, username: id === IG_A ? 'brand_a' : 'brand_b', name: 'Brand', profile_picture_url: 'https://cdn.example/p.jpg' });
      }
      if (p.endsWith('/subscribed_apps')) return send({ success: true });
      if (p === `/v23.0/${IG_A}/media`) return send({ data: [{ id: 'm1', caption: 'Reel', media_type: 'VIDEO', media_product_type: 'REELS', thumbnail_url: 'https://cdn.example/t.jpg' }] });
      if (p.endsWith('/messages')) return send({ recipient_id: 'r', message_id: 'm' });
      if (p.endsWith('/replies')) return send({ id: 'reply-1' });
      send({ error: { message: `unexpected ${p}` } }, 404);
    });
  });
  await new Promise((r) => fake.listen(0, r));
  fakeUrl = `http://localhost:${fake.address().port}`;

  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodm-unified-'));
  app = await createCloudApp({
    env: {
      PORT: '0',
      PUBLIC_URL: 'https://apavin.test',
      BASE_PATH: '/autodm',
      IG_APP_ID: '555',
      IG_APP_SECRET: APP_SECRET,
      IG_LOGIN_CONFIG_ID: CONFIG_ID,
      WEBHOOK_VERIFY_TOKEN: 'verify-me',
      SESSION_SECRET: 'session-secret-at-least-24-chars',
      ENCRYPTION_KEY: 'encryption-key-for-tests',
      SSO_SECRET: SSO,
      DATA_DIR: dir,
      GRAPH_API_HOST: fakeUrl,
      FB_AUTH_HOST: fakeUrl,
      MAX_ACCOUNTS_PER_USER: '1',
      RETRY_DELAY_MS: '1',
    },
    log: silent,
  });
  url = `http://localhost:${await app.start()}`;

  const token = signToken({ sub: 'user-1', email: 'a@example.com', name: 'A', exp: Math.floor(Date.now() / 1000) + 120 }, SSO);
  const r = await fetch(`${url}/autodm/sso?token=${token}`, { redirect: 'manual' });
  cookie = r.headers.get('set-cookie').split(';')[0];
});

after(async () => {
  await app.stop();
  fake.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function req(method, p, { body, headers = {} } = {}) {
  const res = await fetch(url + p, { method, redirect: 'manual', headers: { Cookie: cookie, ...headers }, body });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, location: res.headers.get('location'), text, json };
}

const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
};

test('connect sends people to Facebook Login for Business with the configuration, not scopes', async () => {
  const start = await req('GET', '/autodm/connect');
  assert.equal(start.status, 302);
  const auth = new URL(start.location);
  assert.equal(auth.pathname, '/dialog/oauth');
  assert.equal(auth.searchParams.get('client_id'), '555');
  assert.equal(auth.searchParams.get('config_id'), CONFIG_ID);
  assert.equal(auth.searchParams.get('response_type'), 'code');
  assert.equal(auth.searchParams.get('redirect_uri'), 'https://apavin.test/autodm/oauth/callback');
  assert.equal(auth.searchParams.get('scope'), null);
  assert.ok(auth.searchParams.get('state'));
});

test('callback: code exchange, granted account connected on graph.facebook.com, within the account limit', async () => {
  const state = new URL((await req('GET', '/autodm/connect')).location).searchParams.get('state');
  const bad = await req('GET', `/autodm/oauth/callback?code=nope&state=${encodeURIComponent(state)}`);
  assert.match(bad.location, /notice=connect_failed/);

  calls = [];
  const ok = await req('GET', `/autodm/oauth/callback?code=${encodeURIComponent('good-code#_')}&state=${encodeURIComponent(state)}`);
  assert.equal(ok.location, `/autodm/app?notice=connected&account=${IG_A}`);

  const sub = calls.find((c) => c.path === `/v23.0/${IG_A}/subscribed_apps`);
  assert.ok(sub, 'subscribed by account id');
  assert.equal(sub.auth, 'Bearer system-user-token');
  assert.deepEqual(JSON.parse(sub.body).subscribed_fields, ['comments', 'messages']);
  assert.ok(!calls.some((c) => c.path === `/v23.0/${IG_B}/subscribed_apps`), 'second account skipped: limit is 1');
  assert.ok(!calls.some((c) => c.path.includes('ig_exchange_token') || c.path === '/access_token'), 'no Instagram-login token swap');

  const me = await req('GET', '/autodm/api/me');
  assert.equal(me.json.accounts.length, 1);
  assert.equal(me.json.accounts[0].username, 'brand_a');
  assert.ok(!me.text.includes('system-user-token'), 'token never sent to the browser');
  const saved = app.store.getAccount(IG_A);
  assert.equal(saved.login, 'unified');
  assert.equal(saved.fbUserId, FB_USER);
  assert.equal(saved.tokenExpiresAt, null);
});

test('posts picker lists media by account id, not /me', async () => {
  calls = [];
  const r = await req('GET', `/autodm/api/accounts/${IG_A}/media`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.media[0].id, 'm1');
  assert.ok(calls.some((c) => c.path === `/v23.0/${IG_A}/media`));
});

test('a comment gets its private reply through graph.facebook.com/{ig-id}/messages', async () => {
  await req('PUT', `/autodm/api/accounts/${IG_A}/rules`, {
    body: JSON.stringify({ rules: [{ name: 'Guide', trigger: 'comment', match: 'contains', keywords: ['guide'], dm: ['Here you go {username}'], publicReply: [], cooldownMinutes: 60 }] }),
    headers: { 'Content-Type': 'application/json', 'X-AutoDM': '1' },
  });
  calls = [];
  const raw = JSON.stringify({ object: 'instagram', entry: [{ id: IG_A, changes: [{ field: 'comments', value: { id: 'c-1', text: 'guide please', from: { id: 'fan', username: 'fan' }, media: { id: 'm1' } } }] }] });
  const r = await req('POST', '/autodm/webhook', { body: raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(raw, APP_SECRET) } });
  assert.equal(r.status, 200);
  assert.ok(await until(() => calls.some((c) => c.path === `/v23.0/${IG_A}/messages`)));
  const dm = calls.find((c) => c.path === `/v23.0/${IG_A}/messages`);
  assert.equal(dm.auth, 'Bearer system-user-token');
  assert.deepEqual(JSON.parse(dm.body).recipient, { comment_id: 'c-1' });
});

test('token refresh skips Unified login accounts: their tokens do not expire', async () => {
  app.store.getAccount(IG_A).tokenRefreshedAt = 0;
  calls = [];
  await app.engine.refreshTokens();
  assert.ok(!calls.some((c) => c.path.includes('refresh_access_token')));
});

test('Meta deauthorize with the Facebook user id removes the account', async () => {
  const payload = Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', user_id: FB_USER })).toString('base64url');
  const sig = crypto.createHmac('sha256', APP_SECRET).update(payload).digest('base64url');
  const r = await req('POST', '/autodm/meta/deauthorize', {
    body: `signed_request=${sig}.${payload}`,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(r.status, 200);
  assert.equal(app.store.getAccount(IG_A), undefined);
});

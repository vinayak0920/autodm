// Hosted mode end to end: Apavin sign-in hand-off, Instagram login, rules API, webhooks,
// Meta callbacks and persistence, against a fake Instagram/Graph API.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createCloudApp } from '../src/cloud/app.js';
import { loadCloudConfig } from '../src/cloud/config.js';
import { signToken } from '../src/cloud/security.js';
import { sign } from '../src/server.js';
import { CloudStore, mongoBackend } from '../src/cloud/store.js';
import { fakeMongo } from './fake-mongo.js';

const APP_SECRET = 'meta-app-secret';
const SSO = 'sso-shared-secret-for-tests';
const IG = '17841400000000001';
const silent = { debug() {}, info() {}, warn() {}, error() {} };

let fake, fakeUrl, app, url, dir;
let calls = [];
let failSends = false;

function startFake() {
  return new Promise((resolve) => {
    fake = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const u = new URL(req.url, 'http://x');
        const call = { method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), auth: req.headers.authorization, body };
        calls.push(call);
        const send = (obj, status = 200) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        if (u.pathname === '/oauth/access_token') {
          const f = new URLSearchParams(body);
          if (f.get('code') !== 'good-code' || f.get('client_secret') !== APP_SECRET) return send({ error_type: 'OAuthException', error_message: 'bad code' }, 400);
          return send({ data: [{ access_token: 'short-token', user_id: IG, permissions: 'instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments' }] });
        }
        if (u.pathname === '/access_token') return send({ access_token: 'long-token', token_type: 'bearer', expires_in: 5184000 });
        if (u.pathname === '/refresh_access_token') return send({ access_token: 'refreshed-token', expires_in: 5184000 });
        if (u.pathname === '/v23.0/me') return send({ user_id: IG, username: 'mybrand', name: 'My Brand', profile_picture_url: 'https://cdn.example/p.jpg', account_type: 'BUSINESS' });
        if (u.pathname === '/v23.0/me/media') return send({ data: [{ id: 'm1', caption: 'Reel one', media_type: 'VIDEO', media_product_type: 'REELS', thumbnail_url: 'https://cdn.example/t.jpg', permalink: 'https://instagram.com/p/1' }] });
        if (u.pathname.endsWith('/subscribed_apps')) return send({ success: true });
        if (u.pathname.endsWith('/messages')) {
          if (failSends) return send({ error: { message: 'Error validating access token', code: 190 } }, 400);
          return send({ recipient_id: 'r', message_id: 'm' });
        }
        if (u.pathname.endsWith('/replies')) return send({ id: 'reply-1' });
        send({ error: { message: 'not found' } }, 404);
      });
    });
    fake.listen(0, () => resolve(`http://localhost:${fake.address().port}`));
  });
}

function env(port = 0) {
  return {
    PORT: String(port),
    PUBLIC_URL: 'https://apavin.test',
    BASE_PATH: '/autodm',
    IG_APP_ID: '123',
    IG_APP_SECRET: APP_SECRET,
    WEBHOOK_VERIFY_TOKEN: 'verify-me',
    SESSION_SECRET: 'session-secret-at-least-24-chars',
    ENCRYPTION_KEY: 'encryption-key-for-tests',
    SSO_SECRET: SSO,
    DATA_DIR: dir,
    GRAPH_API_HOST: fakeUrl,
    IG_AUTH_HOST: fakeUrl,
    IG_TOKEN_HOST: fakeUrl,
    RETRY_DELAY_MS: '1',
  };
}

async function boot() {
  app = await createCloudApp({ env: env(), log: silent });
  url = `http://localhost:${await app.start()}`;
}

/** Minimal fetch that never follows redirects. */
async function req(method, p, { cookie, body, headers = {} } = {}) {
  const res = await fetch(url + p, {
    method,
    redirect: 'manual',
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body && typeof body !== 'string' ? { 'Content-Type': 'application/json', 'X-AutoDM': '1' } : {}), ...headers },
    body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, location: res.headers.get('location'), setCookie: res.headers.get('set-cookie'), text, json };
}

const ssoToken = (sub, email, exp = Math.floor(Date.now() / 1000) + 120) => signToken({ sub, email, name: 'Test', exp }, SSO);
async function signIn(sub = 'user-1', email = 'a@example.com') {
  const r = await req('GET', `/autodm/sso?token=${ssoToken(sub, email)}`);
  assert.equal(r.status, 302);
  assert.equal(r.location, '/autodm/app');
  return r.setCookie.split(';')[0];
}
const webhook = (payload) => {
  const raw = JSON.stringify(payload);
  return req('POST', '/autodm/webhook', { body: raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(raw, APP_SECRET) } });
};
const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
};

let cookie;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodm-'));
  fakeUrl = await startFake();
  await boot();
});

after(async () => {
  await app.stop();
  fake.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('config refuses to start without the secrets hosted mode needs', () => {
  assert.throws(() => loadCloudConfig({ IG_APP_ID: '1' }), /IG_APP_SECRET/);
  assert.throws(() => loadCloudConfig({ ...env(), SESSION_SECRET: 'short' }), /24 characters/);
});

test('landing page is public, the dashboard needs a sign-in', async () => {
  const home = await req('GET', '/autodm/');
  assert.equal(home.status, 200);
  assert.match(home.text, /They comment/);
  assert.match(home.text, /href="https:\/\/apavin.test\/autodm\/start"/);
  assert.doesNotMatch(home.text, /\{\{/);
  assert.doesNotMatch(home.text, /\u2014/, 'no em dashes in copy');
  const css = await req('GET', '/autodm/assets/styles.css');
  assert.equal(css.status, 200);
  const traversal = await req('GET', '/autodm/assets/..%2f..%2fserver.js');
  assert.equal(traversal.status, 404);
  const appPage = await req('GET', '/autodm/app');
  assert.equal(appPage.status, 302);
  assert.equal(appPage.location, 'https://apavin.test/autodm/start');
  const api = await req('GET', '/autodm/api/me');
  assert.equal(api.status, 401);
});

test('SSO hand-off: valid token signs in once, forged or reused tokens do not', async () => {
  const forged = signToken({ sub: 'x', exp: Math.floor(Date.now() / 1000) + 60 }, 'wrong-secret');
  assert.equal((await req('GET', `/autodm/sso?token=${forged}`)).location, 'https://apavin.test/autodm/start');
  const expired = ssoToken('x', 'x@x', Math.floor(Date.now() / 1000) - 5);
  assert.equal((await req('GET', `/autodm/sso?token=${expired}`)).location, 'https://apavin.test/autodm/start');

  const t = ssoToken('user-1', 'a@example.com');
  const first = await req('GET', `/autodm/sso?token=${t}`);
  assert.equal(first.location, '/autodm/app');
  assert.match(first.setCookie, /HttpOnly/);
  assert.match(first.setCookie, /Secure/);
  assert.match(first.setCookie, /Path=\/autodm/);
  const again = await req('GET', `/autodm/sso?token=${t}`);
  assert.equal(again.location, 'https://apavin.test/autodm/start', 'tokens are single use');
  cookie = first.setCookie.split(';')[0];

  const page = await req('GET', '/autodm/app', { cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /assets\/app\.js/);
});

test('Connect Instagram: OAuth redirect, code exchange, subscription, no token leaks', async () => {
  const start = await req('GET', '/autodm/connect', { cookie });
  assert.equal(start.status, 302);
  const auth = new URL(start.location);
  assert.equal(auth.pathname, '/oauth/authorize');
  assert.equal(auth.searchParams.get('client_id'), '123');
  assert.equal(auth.searchParams.get('redirect_uri'), 'https://apavin.test/autodm/oauth/callback');
  assert.match(auth.searchParams.get('scope'), /instagram_business_manage_comments/);
  const state = auth.searchParams.get('state');

  // A state minted for someone else is rejected.
  const other = await signIn('user-2', 'b@example.com');
  const stolen = await req('GET', `/autodm/oauth/callback?code=good-code&state=${encodeURIComponent(state)}`, { cookie: other });
  assert.match(stolen.location, /notice=expired/);

  const bad = await req('GET', `/autodm/oauth/callback?code=bad-code&state=${encodeURIComponent(state)}`, { cookie });
  assert.match(bad.location, /notice=connect_failed/);

  const denied = await req('GET', `/autodm/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}`, { cookie });
  assert.match(denied.location, /notice=cancelled/);

  calls = [];
  const ok = await req('GET', `/autodm/oauth/callback?code=${encodeURIComponent('good-code#_')}&state=${encodeURIComponent(state)}`, { cookie });
  assert.equal(ok.location, `/autodm/app?notice=connected&account=${IG}`);
  assert.ok(calls.some((c) => c.path === `/v23.0/${IG}/subscribed_apps` && c.method === 'POST' && c.query.subscribed_fields === 'comments,messages' && c.auth === 'Bearer long-token'));

  const me = await req('GET', '/autodm/api/me', { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.accounts.length, 1);
  const acct = me.json.accounts[0];
  assert.equal(acct.username, 'mybrand');
  assert.equal(acct.status, 'active');
  assert.equal(acct.rules.length, 1, 'gets a starter rule');
  assert.equal(acct.rules[0].enabled, false, 'starter rule is off until they edit it');
  assert.ok(!me.text.includes('long-token') && !('token' in acct), 'token never sent to the browser');

  const theirs = await req('GET', '/autodm/api/me', { cookie: other });
  assert.equal(theirs.json.accounts.length, 0);
  const peek = await req('GET', `/autodm/api/accounts/${IG}/activity`, { cookie: other });
  assert.equal(peek.status, 404, 'other users cannot read this account');
});

test('rules API: friendly validation, CSRF header, save', async () => {
  const noHeader = await fetch(`${url}/autodm/api/accounts/${IG}/rules`, { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{"rules":[]}' });
  assert.equal(noHeader.status, 403);

  let r = await req('PUT', `/autodm/api/accounts/${IG}/rules`, { cookie, body: { rules: [{ name: 'Guide', trigger: 'comment', match: 'contains', keywords: [], dm: ['hi'] }] } });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /"Guide": add at least one keyword/);

  r = await req('PUT', `/autodm/api/accounts/${IG}/rules`, { cookie, body: { rules: [{ name: 'Guide', trigger: 'comment', keywords: ['link'], dm: ['hi'], link: { title: 'Go', url: '' } }] } });
  assert.match(r.json.error, /add the link, or switch the link button off/);

  r = await req('PUT', `/autodm/api/accounts/${IG}/rules`, { cookie, body: { rules: [{ name: 'Guide', trigger: 'comment', keywords: ['link'], dm: ['hi'], link: { title: 'Go', url: 'javascript:alert(1)' } }] } });
  assert.match(r.json.error, /must be a full web address/);

  r = await req('PUT', `/autodm/api/accounts/${IG}/rules`, { cookie, body: { rules: [{ name: 'Guide', trigger: 'comment', keywords: ['link'], dm: ['hi'], _pickPosts: true, posts: [] }] } });
  assert.match(r.json.error, /pick at least one post/);

  r = await req('PUT', `/autodm/api/accounts/${IG}/rules`, {
    cookie,
    body: {
      rules: [
        { name: 'Guide', enabled: true, trigger: 'comment', match: 'contains', keywords: ['LINK', 'guide'], dm: ['Hey {username|there}! Here it is'], link: { title: 'Get the guide', url: 'https://example.com/guide' }, publicReply: ['Check your DMs!'], cooldownMinutes: 60 },
        { name: 'Guide', enabled: true, trigger: 'dm', match: 'contains', keywords: ['price'], dm: ['Prices are on the site'], publicReply: ['ignored for DMs'] },
        { name: 'Story', enabled: true, trigger: 'story_mention', match: 'contains', keywords: [], dm: ['Thanks for the mention'] },
      ],
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.account.activeRules, 3);
  assert.equal(r.json.account.rules[1].name, 'Guide (2)', 'duplicate names get numbered');
  assert.deepEqual(r.json.account.rules[1].publicReply, [], 'public replies only on comment rules');
  assert.equal(r.json.account.rules[2].match, 'any', 'mentions always match');
});

test('rule tester previews the reply without sending', async () => {
  calls = [];
  const hit = await req('POST', `/autodm/api/accounts/${IG}/test`, { cookie, body: { trigger: 'comment', text: 'send the Guide pls' } });
  assert.equal(hit.json.match.rule, 'Guide');
  assert.equal(hit.json.match.dm, 'Hey yourfollower! Here it is');
  assert.equal(hit.json.match.publicReply, 'Check your DMs!');
  const miss = await req('POST', `/autodm/api/accounts/${IG}/test`, { cookie, body: { trigger: 'comment', text: 'guidelines' } });
  assert.equal(miss.json.match, null, 'whole words only');
  assert.equal(calls.length, 0);
});

test('webhook: comment gets a private reply and a public reply on the right account', async () => {
  const verify = await req('GET', '/autodm/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=abc');
  assert.equal(verify.text, 'abc');
  const badVerify = await req('GET', '/autodm/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=abc');
  assert.equal(badVerify.status, 403);
  const unsigned = await req('POST', '/autodm/webhook', { body: '{"object":"instagram"}', headers: { 'Content-Type': 'application/json' } });
  assert.equal(unsigned.status, 401);

  calls = [];
  const payload = { object: 'instagram', entry: [{ id: IG, time: 1, changes: [{ field: 'comments', value: { id: 'c-1', text: 'LINK please', from: { id: 'u-9', username: 'riya' }, media: { id: 'm1' } } }] }] };
  assert.equal((await webhook(payload)).status, 200);
  assert.ok(await until(() => calls.some((c) => c.path.endsWith('/replies'))));
  const dm = calls.find((c) => c.path === `/v23.0/${IG}/messages`);
  const sent = JSON.parse(dm.body);
  assert.deepEqual(sent.recipient, { comment_id: 'c-1' });
  assert.equal(sent.message.attachment.payload.text, 'Hey riya! Here it is');
  assert.equal(sent.message.attachment.payload.buttons[0].url, 'https://example.com/guide');
  assert.equal(dm.auth, 'Bearer long-token', 'decrypted per-account token');

  calls = [];
  await webhook(payload); // Meta retries the same comment
  await webhook({ object: 'instagram', entry: [{ id: IG, changes: [{ field: 'comments', value: { id: 'c-2', text: 'link again', from: { id: 'u-9', username: 'riya' } } }] }] }); // cooldown
  await webhook({ object: 'instagram', entry: [{ id: '999', changes: [{ field: 'comments', value: { id: 'c-3', text: 'link', from: { id: 'u-1' } } }] }] }); // unknown account
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(calls.filter((c) => c.path.endsWith('/messages')).length, 0);

  const act = await req('GET', `/autodm/api/accounts/${IG}/activity`, { cookie });
  const types = act.json.events.map((e) => e.type);
  assert.deepEqual(types, ['cooldown', 'sent']);
  assert.equal(act.json.events[1].who, '@riya');
  const me = await req('GET', '/autodm/api/me', { cookie });
  assert.equal(me.json.accounts[0].stats.sent, 1);
});

test('webhook: keyword DM and story mention, paused accounts stay quiet', async () => {
  calls = [];
  await webhook({ object: 'instagram', entry: [{ id: IG, messaging: [{ sender: { id: 'u-5' }, recipient: { id: IG }, message: { mid: 'mid-1', text: 'what is the PRICE?' } }] }] });
  assert.ok(await until(() => calls.some((c) => c.path.endsWith('/messages'))));
  assert.deepEqual(JSON.parse(calls.find((c) => c.path.endsWith('/messages')).body).message, { text: 'Prices are on the site' });

  calls = [];
  await webhook({ object: 'instagram', entry: [{ id: IG, messaging: [{ sender: { id: 'u-6' }, recipient: { id: IG }, message: { mid: 'mid-2', attachments: [{ type: 'story_mention', payload: { url: 'x' } }] } }] }] });
  assert.ok(await until(() => calls.some((c) => c.path.endsWith('/messages'))));

  const paused = await req('POST', `/autodm/api/accounts/${IG}/pause`, { cookie, body: { paused: true } });
  assert.equal(paused.json.account.paused, true);
  calls = [];
  await webhook({ object: 'instagram', entry: [{ id: IG, messaging: [{ sender: { id: 'u-7' }, recipient: { id: IG }, message: { mid: 'mid-3', text: 'price' } }] }] });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(calls.length, 0);
  await req('POST', `/autodm/api/accounts/${IG}/pause`, { cookie, body: { paused: false } });
});

test('an expired Instagram token marks the account for reconnect', async () => {
  failSends = true;
  await webhook({ object: 'instagram', entry: [{ id: IG, messaging: [{ sender: { id: 'u-8' }, recipient: { id: IG }, message: { mid: 'mid-4', text: 'price' } }] }] });
  assert.ok(await until(() => app.store.getAccount(IG).status === 'reconnect'));
  failSends = false;
  const me = await req('GET', '/autodm/api/me', { cookie });
  assert.equal(me.json.accounts[0].status, 'reconnect');
  const act = await req('GET', `/autodm/api/accounts/${IG}/activity`, { cookie });
  assert.equal(act.json.events[0].type, 'failed');

  // Reconnecting brings it back with rules intact.
  const start = await req('GET', '/autodm/connect', { cookie });
  const state = new URL(start.location).searchParams.get('state');
  await req('GET', `/autodm/oauth/callback?code=good-code&state=${encodeURIComponent(state)}`, { cookie });
  const after = (await req('GET', '/autodm/api/me', { cookie })).json.accounts[0];
  assert.equal(after.status, 'active');
  assert.equal(after.rules.length, 3);
});

test('posts picker lists recent media', async () => {
  const r = await req('GET', `/autodm/api/accounts/${IG}/media`, { cookie });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.media[0], { id: 'm1', caption: 'Reel one', type: 'Reel', thumb: 'https://cdn.example/t.jpg', permalink: 'https://instagram.com/p/1' });
});

test('data is persisted with the token encrypted, and survives a restart', async () => {
  await app.store.flush();
  const file = fs.readFileSync(path.join(dir, 'cloud.json'), 'utf8');
  assert.ok(!file.includes('long-token'), 'token is not stored in plain text');
  assert.ok(file.includes('"mybrand"'));
  await app.stop();
  await boot();
  const me = await req('GET', '/autodm/api/me', { cookie });
  assert.equal(me.json.accounts[0].username, 'mybrand', 'session cookie still valid, account restored');
  calls = [];
  await webhook({ object: 'instagram', entry: [{ id: IG, changes: [{ field: 'comments', value: { id: 'c-1', text: 'LINK please', from: { id: 'u-9', username: 'riya' } } }] }] });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(calls.length, 0, 'duplicate protection survives restarts');
});

test('Meta deauthorize and data deletion callbacks remove the account', async () => {
  const signed = (data) => {
    const body = Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', ...data })).toString('base64url');
    const sig = crypto.createHmac('sha256', APP_SECRET).update(body).digest('base64url');
    return `signed_request=${encodeURIComponent(`${sig}.${body}`)}`;
  };
  const forged = await req('POST', '/autodm/meta/data-deletion', { body: `signed_request=${encodeURIComponent('abc.def')}`, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(forged.status, 400);
  const del = await req('POST', '/autodm/meta/data-deletion', { body: signed({ user_id: IG }), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(del.status, 200);
  assert.match(del.json.url, /^https:\/\/apavin\.test\/autodm\/meta\/deletion-status\?code=/);
  assert.ok(del.json.confirmation_code);
  assert.equal(app.store.getAccount(IG), undefined);
  const status = await req('GET', `/autodm/meta/deletion-status?code=${del.json.confirmation_code}`);
  assert.match(status.text, /has been deleted/);
  const me = await req('GET', '/autodm/api/me', { cookie });
  assert.equal(me.json.accounts.length, 0);
});

test('token refresh runs weekly per account', async () => {
  const start = await req('GET', '/autodm/connect', { cookie });
  const state = new URL(start.location).searchParams.get('state');
  await req('GET', `/autodm/oauth/callback?code=good-code&state=${encodeURIComponent(state)}`, { cookie });
  const acct = app.store.getAccount(IG);
  acct.tokenRefreshedAt = Date.now() - 8 * 86400000;
  calls = [];
  await app.engine.refreshTokens();
  assert.ok(calls.some((c) => c.path === '/refresh_access_token' && c.query.access_token === 'long-token'));
  calls = [];
  await webhook({ object: 'instagram', entry: [{ id: IG, messaging: [{ sender: { id: 'u-20' }, recipient: { id: IG }, message: { mid: 'mid-20', text: 'hi' } }] }] });
  // Fresh connection starts with the starter rule (off), so nothing is sent; but the token is the refreshed one.
  assert.equal(app.engine.clientFor(acct).getToken(), 'refreshed-token');
});

test('self-host password mode', async () => {
  const a = await createCloudApp({ env: { ...env(), SSO_SECRET: '', ADMIN_PASSWORD: 'open-sesame', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'autodm-pw-')) }, log: silent });
  const port = await a.start();
  const base = `http://localhost:${port}`;
  assert.equal((await fetch(`${base}/autodm/app`, { redirect: 'manual' })).headers.get('location'), '/autodm/login');
  const wrong = await fetch(`${base}/autodm/login`, { method: 'POST', body: 'password=nope', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'manual' });
  assert.equal(wrong.status, 401);
  const right = await fetch(`${base}/autodm/login`, { method: 'POST', body: 'password=open-sesame', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'manual' });
  assert.equal(right.status, 302);
  assert.ok(right.headers.get('set-cookie').startsWith('autodm_session='));
  await a.stop();
});

test('MongoDB backend writes and reads through the same interface', async () => {
  const { docs, client } = fakeMongo();
  const backend = await mongoBackend('', 'autodm', { client });
  const s1 = new CloudStore(backend);
  await s1.load();
  s1.saveAccount({ id: 'a1', ownerId: 'u', username: 'x', status: 'active', rules: [] });
  s1.stateFor('a1').markSeen('c:1');
  s1.addActivity('a1', { type: 'sent', at: 1 });
  s1.saveDeletion('code1', { at: 2, igUserId: 'old' });
  await s1.flush();
  const s2 = new CloudStore(backend);
  await s2.load();
  assert.equal(s2.getAccount('a1').username, 'x');
  assert.ok(s2.stateFor('a1').hasSeen('c:1'));
  assert.equal(s2.activityFor('a1').length, 1);
  assert.equal(s2.getDeletion('code1').igUserId, 'old');
  s2.removeAccount('a1');
  await s2.flush();
  assert.equal(docs.autodm_accounts.size, 0);
  assert.equal(docs.autodm_state.size, 0);
});

test('MongoDB backend: two requests saving at once keep both changes', async () => {
  const { client } = fakeMongo();
  const backend = await mongoBackend('', 'autodm', { client });
  const setup = new CloudStore(backend);
  await setup.load();
  setup.saveAccount({ id: 'a1', ownerId: 'u', username: 'x', status: 'active', rules: [{ name: 'old' }], stats: { sent: 3, failed: 0 } });
  await setup.flush();

  // Two serverless requests load the same data, then each saves.
  const page = new CloudStore(backend);
  const webhook = new CloudStore(backend);
  await Promise.all([page.load(), webhook.load()]);
  const acc = page.getAccount('a1');
  acc.rules = [{ name: 'new' }];
  page.saveAccount(acc);
  page.stateFor('a1').setCooldown('rule.with.dots:p1');
  webhook.patchAccount('a1', { inc: { 'stats.sent': 1 }, set: { 'stats.lastEventAt': 9 } });
  webhook.stateFor('a1').markSeen('c:2');
  webhook.addActivity('a1', { type: 'sent', at: 9 });
  await webhook.flush();
  await page.flush();

  const after = new CloudStore(backend);
  await after.load();
  const a = after.getAccount('a1');
  assert.deepEqual(a.rules, [{ name: 'new' }], 'the rules saved on the page survive');
  assert.equal(a.stats.sent, 4, 'the webhook count survives the page save');
  assert.equal(a.stats.lastEventAt, 9);
  assert.ok(after.stateFor('a1').hasSeen('c:2'));
  assert.ok(after.stateFor('a1').onCooldown('rule.with.dots:p1', 60), 'keys with dots round-trip');
  assert.equal(after.activityFor('a1').length, 1);

  assert.equal(await after.claimOnce('sso:abc', Date.now() + 60000), true);
  assert.equal(await page.claimOnce('sso:abc', Date.now() + 60000), false, 'single use across instances');
});

// The Vercel function (api/index.js): every request gets a fresh store from MongoDB, so these
// tests check that sign-in, rules, webhooks and the cron work across separate requests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createVercelHandler } from '../api/index.js';
import { loadCloudConfig } from '../src/cloud/config.js';
import { CloudStore, mongoBackend } from '../src/cloud/store.js';
import { createCipher, signToken } from '../src/cloud/security.js';
import { sign } from '../src/server.js';
import { fakeMongo } from './fake-mongo.js';

const APP_SECRET = 'meta-app-secret';
const SSO = 'sso-shared-secret-for-tests';
const ENC = 'encryption-key-for-tests';
const IG = '17841400000000002';
const silent = { debug() {}, info() {}, warn() {}, error() {} };

let graph, graphUrl, server, url, backend;
let calls = [];
const background = [];

before(async () => {
  graph = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push({ method: req.method, path: new URL(req.url, 'http://x').pathname, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.includes('refresh_access_token')) return res.end(JSON.stringify({ access_token: 'fresh', expires_in: 5184000 }));
      res.end(JSON.stringify(req.url.endsWith('/replies') ? { id: 'reply-9' } : { message_id: 'm' }));
    });
  });
  await new Promise((r) => graph.listen(0, r));
  graphUrl = `http://localhost:${graph.address().port}`;

  const { client } = fakeMongo();
  backend = await mongoBackend('', 'autodm', { client });
  const config = loadCloudConfig({
    PUBLIC_URL: 'https://apavin.test',
    BASE_PATH: '/autodm',
    IG_APP_ID: '123',
    IG_APP_SECRET: APP_SECRET,
    WEBHOOK_VERIFY_TOKEN: 'verify-me',
    SESSION_SECRET: 'session-secret-at-least-24-chars',
    ENCRYPTION_KEY: ENC,
    SSO_SECRET: SSO,
    GRAPH_API_HOST: graphUrl,
    RETRY_DELAY_MS: '1',
  });
  process.env.CRON_SECRET = 'cron-secret';
  const handler = createVercelHandler({
    setup: async () => ({ config, backend }),
    waitUntil: (p) => background.push(p),
    log: silent,
  });
  server = http.createServer(handler);
  await new Promise((r) => server.listen(0, r));
  url = `http://localhost:${server.address().port}`;

  // A connected account, written straight to the database.
  const seed = new CloudStore(backend);
  await seed.load();
  seed.saveAccount({
    id: IG,
    ownerId: 'user-1',
    username: 'mybrand',
    status: 'active',
    token: createCipher(ENC).encrypt('ig-token'),
    tokenRefreshedAt: 0,
    rules: [{ name: 'Guide', trigger: 'comment', match: 'contains', keywords: ['guide'], dm: ['Here you go {username}'], publicReply: ['Sent!'], cooldownMinutes: 60 }],
    rulesVersion: 1,
    stats: { sent: 0, failed: 0 },
  });
  await seed.flush();
});

after(() => {
  server.close();
  graph.close();
  delete process.env.CRON_SECRET;
});

async function req(method, p, { cookie, body, headers = {} } = {}) {
  const res = await fetch(url + p, {
    method,
    redirect: 'manual',
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body,
  });
  return { status: res.status, location: res.headers.get('location'), setCookie: res.headers.get('set-cookie'), text: await res.text() };
}

const settle = async () => {
  await Promise.all(background.splice(0));
};
const load = async () => {
  const s = new CloudStore(backend);
  await s.load();
  return s;
};
const comment = (id, text, from = { id: 'fan-1', username: 'fan' }) => {
  const raw = JSON.stringify({ object: 'instagram', entry: [{ id: IG, changes: [{ field: 'comments', value: { id, text, from, media: { id: 'm1' } } }] }] });
  return req('POST', '/autodm/webhook', { body: raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(raw, APP_SECRET) } });
};

let cookie;

test('sign-in token works once, even across requests', async () => {
  const token = signToken({ sub: 'user-1', email: 'a@example.com', name: 'A', exp: Math.floor(Date.now() / 1000) + 120 }, SSO);
  const first = await req('GET', `/autodm/sso?token=${token}`);
  assert.equal(first.location, '/autodm/app');
  cookie = first.setCookie.split(';')[0];
  const again = await req('GET', `/autodm/sso?token=${token}`);
  assert.notEqual(again.location, '/autodm/app');
});

test('a rule saved in one request is used by the next webhook', async () => {
  const rules = [{ name: 'Guide', trigger: 'comment', match: 'contains', keywords: ['ebook'], dm: ['Ebook: {username}'], publicReply: [], cooldownMinutes: 60 }];
  const saved = await req('PUT', `/autodm/api/accounts/${IG}/rules`, {
    cookie,
    body: JSON.stringify({ rules }),
    headers: { 'Content-Type': 'application/json', 'X-AutoDM': '1' },
  });
  assert.equal(saved.status, 200, saved.text);

  calls = [];
  const r = await comment('c-100', 'send the ebook please');
  assert.equal(r.status, 200);
  await settle();
  const dm = calls.find((c) => c.path.endsWith('/messages'));
  assert.ok(dm, 'DM sent');
  assert.match(dm.body, /Ebook: fan/);

  const s = await load();
  assert.equal(s.getAccount(IG).stats.sent, 1);
  assert.equal(s.activityFor(IG)[0].type, 'sent');
  assert.equal(s.getAccount(IG).rules[0].keywords[0], 'ebook', 'the webhook did not undo the saved rules');
});

test('the same comment delivered twice is answered once', async () => {
  calls = [];
  await comment('c-100', 'send the ebook please');
  await settle();
  assert.equal(calls.filter((c) => c.path.endsWith('/messages')).length, 0);
});

test('webhook with a bad signature is refused', async () => {
  const r = await req('POST', '/autodm/webhook', { body: '{}', headers: { 'X-Hub-Signature-256': 'sha256=bad' } });
  assert.equal(r.status, 401);
});

test('cron needs the secret, then refreshes week-old tokens', async () => {
  assert.equal((await req('GET', '/autodm/cron/refresh')).status, 401);
  const ok = await req('GET', '/autodm/cron/refresh', { headers: { Authorization: 'Bearer cron-secret' } });
  assert.equal(ok.status, 200, ok.text);
  const s = await load();
  assert.equal(createCipher(ENC).decrypt(s.getAccount(IG).token), 'fresh');
  assert.ok(s.getAccount(IG).tokenRefreshedAt > Date.now() - 60000);
});

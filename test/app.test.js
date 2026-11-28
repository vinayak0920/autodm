// End-to-end: real HTTP server + a fake Graph API, checking what gets "sent".
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { validateRules } from '../src/rules.js';
import { sign } from '../src/server.js';

const SECRET = 'test-secret';
const ACCOUNT = '1784';
const silent = { debug() {}, info() {}, warn() {}, error() {} };

let graph, graphUrl, app, appUrl;
let calls = [];
let rejectButtons = false;

before(async () => {
  graph = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const call = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, body: body ? JSON.parse(body) : null };
      calls.push(call);
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname.endsWith('/me')) return res.end(JSON.stringify({ user_id: ACCOUNT, username: 'mybrand' }));
      if (url.pathname.endsWith('/refresh_access_token')) return res.end(JSON.stringify({ access_token: 'refreshed', expires_in: 5184000 }));
      if (url.pathname.endsWith('/messages')) {
        if (rejectButtons && call.body.message.attachment) {
          res.statusCode = 400;
          return res.end(JSON.stringify({ error: { message: 'unsupported template' } }));
        }
        return res.end(JSON.stringify({ recipient_id: 'r', message_id: 'm' }));
      }
      if (url.pathname.endsWith('/replies')) return res.end(JSON.stringify({ id: 'reply_1' }));
      if (/\/v23\.0\/\d+$/.test(url.pathname)) return res.end(JSON.stringify({ username: 'dm_user', name: 'DM User' }));
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => graph.listen(0, r));
  graphUrl = `http://localhost:${graph.address().port}`;

  const rules = validateRules({
    rules: [
      { name: 'guide', trigger: 'comment', keywords: ['guide'], dm: 'Hey {username}! Here you go', link: { title: 'Open', url: 'https://example.com' }, publicReply: 'Check DMs!' },
      { name: 'price', trigger: 'dm', keywords: ['price'], dm: 'Hi {username|friend}, prices are on the site' },
      { name: 'story', trigger: 'story_reply', match: 'any', dm: 'Thanks for the story reply' },
    ],
  });
  const config = {
    port: 0, accessToken: 'tok', appSecret: SECRET, verifyToken: 'verify-me', igUserId: '',
    apiHost: graphUrl, apiVersion: 'v23.0', dataDir: '', dryRun: false, autoRefreshToken: false, maxSendsPerHour: 100,
  };
  app = createApp({ config, rules, log: silent, persist: false, retryDelayMs: 1 });
  appUrl = `http://localhost:${await app.start()}`;
});

after(async () => {
  await app.stop();
  await new Promise((r) => graph.close(r));
});

beforeEach(() => {
  calls = [];
  rejectButtons = false;
});

const post = (payload, signature) => {
  const body = JSON.stringify(payload);
  return fetch(`${appUrl}/webhook`, { method: 'POST', headers: { 'X-Hub-Signature-256': signature ?? sign(body, SECRET) }, body });
};
const settle = () => new Promise((r) => setTimeout(r, 100));
const comment = (id, text, from = { id: '55', username: 'fan' }) => ({
  object: 'instagram',
  entry: [{ id: ACCOUNT, changes: [{ field: 'comments', value: { id, text, from, media: { id: 'media1' } } }] }],
});
const dm = (mid, message, sender = '66') => ({
  object: 'instagram',
  entry: [{ id: ACCOUNT, messaging: [{ sender: { id: sender }, recipient: { id: ACCOUNT }, message: { mid, ...message } }] }],
});

test('webhook verification handshake', async () => {
  const ok = await fetch(`${appUrl}/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=123`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '123');
  const bad = await fetch(`${appUrl}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123`);
  assert.equal(bad.status, 403);
});

test('rejects unsigned or wrongly signed webhooks', async () => {
  assert.equal((await post(comment('c0', 'guide'), 'sha256=deadbeef')).status, 401);
  assert.equal((await post(comment('c0', 'guide'), '')).status, 401);
  await settle();
  assert.equal(calls.filter((c) => c.path.endsWith('/messages')).length, 0);
});

test('comment keyword → private reply with button + public reply', async () => {
  assert.equal((await post(comment('c1', 'Send the GUIDE pls'))).status, 200);
  await settle();
  const msg = calls.find((c) => c.path === `/v23.0/${ACCOUNT}/messages`);
  assert.deepEqual(msg.body.recipient, { comment_id: 'c1' });
  assert.equal(msg.body.message.attachment.payload.text, 'Hey fan! Here you go');
  assert.equal(msg.body.message.attachment.payload.buttons[0].url, 'https://example.com');
  assert.equal(msg.auth, 'Bearer tok');
  const reply = calls.find((c) => c.path === '/v23.0/c1/replies');
  assert.equal(reply.body.message, 'Check DMs!');
});

test('falls back to plain text if button template is rejected', async () => {
  rejectButtons = true;
  await post(comment('c2', 'guide', { id: '77', username: 'other' }));
  await settle();
  const sends = calls.filter((c) => c.path.endsWith('/messages'));
  assert.equal(sends.length, 2);
  assert.equal(sends[1].body.message.text, 'Hey other! Here you go\n\nhttps://example.com');
});

test('duplicate deliveries, own comments, cooldowns and non-matches are ignored', async () => {
  await post(comment('c3', 'guide', { id: '88', username: 'dup' }));
  await post(comment('c3', 'guide', { id: '88', username: 'dup' })); // Meta retry
  await post(comment('c4', 'guide', { id: '88', username: 'dup' })); // same user again, on cooldown
  await post(comment('c5', 'guide', { id: ACCOUNT, username: 'mybrand' })); // ourselves
  await post(comment('c6', 'nice reel', { id: '99', username: 'x' })); // no keyword
  await settle();
  const sends = calls.filter((c) => c.path.endsWith('/messages'));
  assert.equal(sends.length, 1);
  assert.equal(sends[0].body.recipient.comment_id, 'c3');
});

test('DM keyword reply uses profile username', async () => {
  await post(dm('m1', { text: 'what is the price?' }));
  await settle();
  const send = calls.find((c) => c.path.endsWith('/messages'));
  assert.deepEqual(send.body.recipient, { id: '66' });
  assert.equal(send.body.message.text, 'Hi dm_user, prices are on the site');
});

test('story replies trigger story rules; echoes are ignored', async () => {
  await post(dm('m2', { text: 'omg', reply_to: { story: { id: 's1' } } }, '67'));
  await post(dm('m3', { text: 'price', is_echo: true }, ACCOUNT));
  await settle();
  const sends = calls.filter((c) => c.path.endsWith('/messages'));
  assert.equal(sends.length, 1);
  assert.equal(sends[0].body.message.text, 'Thanks for the story reply');
});

test('health check', async () => {
  assert.equal(await (await fetch(`${appUrl}/health`)).text(), 'ok');
});

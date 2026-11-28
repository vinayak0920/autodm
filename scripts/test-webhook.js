#!/usr/bin/env node
// Send a fake, correctly signed webhook to your local server to test your rules.
//
//   node scripts/test-webhook.js comment "send me the guide"
//   node scripts/test-webhook.js dm "how much is it?"
//   node scripts/test-webhook.js story_reply "love this"
//   node scripts/test-webhook.js story_mention
//
// Run the server with DRY_RUN=true so nothing is actually sent.
import { loadDotEnv } from '../src/config.js';
import { sign } from '../src/server.js';

loadDotEnv();
const [type = 'comment', text = 'guide', username = 'test_user'] = process.argv.slice(2);
const secret = process.env.IG_APP_SECRET;
const url = process.env.WEBHOOK_URL || `http://localhost:${process.env.PORT || 3000}/webhook`;
if (!secret) {
  console.error('IG_APP_SECRET is not set (add it to .env).');
  process.exit(1);
}

const accountId = process.env.IG_USER_ID || '17841400000000000';
const id = String(Date.now());
const userId = '99' + id;
let entry;

if (type === 'comment') {
  entry = {
    id: accountId,
    time: Math.floor(Date.now() / 1000),
    changes: [
      {
        field: 'comments',
        value: { id: `comment_${id}`, text, from: { id: userId, username }, media: { id: 'media_1', media_product_type: 'REELS' } },
      },
    ],
  };
} else if (['dm', 'story_reply', 'story_mention'].includes(type)) {
  const message = { mid: `mid_${id}`, text };
  if (type === 'story_reply') message.reply_to = { story: { id: 'story_1', url: 'https://example.com/story' } };
  if (type === 'story_mention') {
    delete message.text;
    message.attachments = [{ type: 'story_mention', payload: { url: 'https://example.com/story' } }];
  }
  entry = { id: accountId, time: Date.now(), messaging: [{ sender: { id: userId }, recipient: { id: accountId }, timestamp: Date.now(), message }] };
} else {
  console.error(`Unknown type "${type}". Use: comment | dm | story_reply | story_mention`);
  process.exit(1);
}

const body = JSON.stringify({ object: 'instagram', entry: [entry] });
const res = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(body, secret) },
  body,
});
console.log(`${res.status} ${await res.text()}  (check the server logs to see what it did)`);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateRules, matchesText, findRule, render } from '../src/rules.js';

const one = (r) => validateRules({ rules: [{ trigger: 'comment', dm: 'hi', ...r }] })[0];

test('contains matches whole words, case-insensitively', () => {
  const r = one({ keywords: ['link'] });
  assert.ok(matchesText(r, 'Send me the LINK please'));
  assert.ok(matchesText(r, 'link!!'));
  assert.ok(!matchesText(r, 'linkedin'));
  assert.ok(!matchesText(r, ''));
});

test('multi-word and emoji keywords', () => {
  assert.ok(matchesText(one({ keywords: ['how much'] }), 'ok How much is it?'));
  assert.ok(matchesText(one({ keywords: ['🔥'] }), 'wow🔥🔥'));
});

test('exact ignores surrounding punctuation but not extra words', () => {
  const r = one({ keywords: ['guide'], match: 'exact' });
  assert.ok(matchesText(r, 'Guide!'));
  assert.ok(!matchesText(r, 'the guide'));
});

test('non-latin keywords work', () => {
  assert.ok(matchesText(one({ keywords: ['लिंक'] }), 'मुझे लिंक भेजो'));
});

test('findRule respects order, enabled flag and posts filter', () => {
  const rules = validateRules({
    rules: [
      { name: 'off', trigger: 'comment', keywords: ['x'], dm: 'a', enabled: false },
      { name: 'post', trigger: 'comment', keywords: ['x'], dm: 'b', posts: ['m1'] },
      { name: 'all', trigger: 'comment', keywords: ['x'], dm: 'c' },
      { name: 'dm', trigger: 'dm', match: 'any', dm: 'd' },
    ],
  });
  assert.equal(findRule(rules, { trigger: 'comment', text: 'x', mediaId: 'm1' }).name, 'post');
  assert.equal(findRule(rules, { trigger: 'comment', text: 'x', mediaId: 'm2' }).name, 'all');
  assert.equal(findRule(rules, { trigger: 'dm', text: 'anything' }).name, 'dm');
  assert.equal(findRule(rules, { trigger: 'story_reply', text: 'x' }), undefined);
});

test('render fills placeholders with fallbacks', () => {
  assert.equal(render('Hey {username}!', { username: 'sam' }), 'Hey sam!');
  assert.equal(render('Hey {username|there}!', {}), 'Hey there!');
  assert.equal(render('Hey {username}!', {}), 'Hey!');
});

test('validation gives readable errors', () => {
  assert.throws(() => validateRules({}), /"rules" array/);
  assert.throws(() => validateRules({ rules: [{ trigger: 'nope', dm: 'x' }] }), /trigger/);
  assert.throws(() => validateRules({ rules: [{ trigger: 'comment', dm: 'x', match: 'contains' }] }), /keywords/);
  assert.throws(() => validateRules({ rules: [{ trigger: 'comment', keywords: 'a' }] }), /"dm"/);
  assert.throws(() => validateRules({ rules: [{ trigger: 'dm', keywords: 'a', dm: 'x', publicReply: 'y' }] }), /publicReply/);
  assert.throws(() => validateRules({ rules: [{ trigger: 'dm', keywords: 'a', dm: 'x', link: { url: 'ftp://x' } }] }), /link\.url/);
});

test('the example rules file is valid', async () => {
  const fs = await import('node:fs');
  const raw = JSON.parse(fs.readFileSync(new URL('../rules.example.json', import.meta.url), 'utf8'));
  assert.ok(validateRules(raw).length > 0);
});

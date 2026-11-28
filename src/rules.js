// Rules engine: decides which reply (if any) an incoming comment or message gets.

export const TRIGGERS = ['comment', 'dm', 'story_reply', 'story_mention'];
const MATCH_TYPES = ['contains', 'exact', 'any'];

const toArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const nonEmptyStrings = (v) => toArray(v).filter((s) => typeof s === 'string' && s.trim());

export function normalize(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

const stripEdges = (t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasWordChars = (s) => /[\p{L}\p{N}]/u.test(s);

/** Validate and normalise the parsed rules.json. Throws a readable error on bad config. */
export function validateRules(raw) {
  const list = Array.isArray(raw) ? raw : raw?.rules;
  if (!Array.isArray(list)) throw new Error('Rules file must contain a "rules" array.');

  const names = new Set();
  return list.map((r, i) => {
    const where = `Rule #${i + 1}${r?.name ? ` ("${r.name}")` : ''}`;
    if (!r || typeof r !== 'object') throw new Error(`${where} must be an object.`);
    if (!TRIGGERS.includes(r.trigger)) {
      throw new Error(`${where}: "trigger" must be one of: ${TRIGGERS.join(', ')}.`);
    }

    const keywords = toArray(r.keywords).map(normalize).filter(Boolean);
    const match = r.match || (keywords.length ? 'contains' : 'any');
    if (!MATCH_TYPES.includes(match)) {
      throw new Error(`${where}: "match" must be one of: ${MATCH_TYPES.join(', ')}.`);
    }
    if (match !== 'any' && !keywords.length) {
      throw new Error(`${where}: add "keywords", or set "match": "any" to reply to everything.`);
    }

    const dm = nonEmptyStrings(r.dm);
    if (!dm.length) throw new Error(`${where}: "dm" (the message to send) is required.`);
    if (dm.some((m) => m.length > 1000)) throw new Error(`${where}: "dm" messages must be under 1000 characters.`);

    let link = null;
    if (r.link) {
      if (typeof r.link.url !== 'string' || !/^https?:\/\//i.test(r.link.url)) {
        throw new Error(`${where}: "link.url" must start with http:// or https://.`);
      }
      link = { url: r.link.url, title: String(r.link.title || 'Open link').slice(0, 20) };
    }

    const publicReply = nonEmptyStrings(r.publicReply);
    if (publicReply.length && r.trigger !== 'comment') {
      throw new Error(`${where}: "publicReply" only works with "trigger": "comment".`);
    }

    const name = String(r.name || `rule-${i + 1}`);
    if (names.has(name)) throw new Error(`${where}: rule names must be unique.`);
    names.add(name);

    const cooldownMinutes = r.cooldownMinutes === undefined ? 60 : Number(r.cooldownMinutes);
    if (!Number.isFinite(cooldownMinutes) || cooldownMinutes < 0) {
      throw new Error(`${where}: "cooldownMinutes" must be a number ≥ 0.`);
    }

    return {
      name,
      enabled: r.enabled !== false,
      trigger: r.trigger,
      match,
      keywords,
      posts: toArray(r.posts).map(String),
      dm,
      link,
      publicReply,
      cooldownMinutes,
    };
  });
}

export function matchesText(rule, text) {
  if (rule.match === 'any') return true;
  const t = normalize(text);
  if (!t) return false;

  if (rule.match === 'exact') {
    const bare = stripEdges(t);
    return rule.keywords.some((k) => t === k || bare === k);
  }

  // "contains": whole-word match for words, plain substring for emoji-only keywords.
  return rule.keywords.some((k) => {
    if (!hasWordChars(k)) return t.includes(k);
    return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(k)}(?![\\p{L}\\p{N}])`, 'u').test(t);
  });
}

/** First enabled rule (in file order) that matches the event. */
export function findRule(rules, { trigger, text, mediaId }) {
  return rules.find(
    (r) =>
      r.enabled &&
      r.trigger === trigger &&
      (!r.posts.length || (mediaId && r.posts.includes(String(mediaId)))) &&
      matchesText(r, text),
  );
}

/**
 * Fill {placeholders}. Supports fallbacks: "Hey {username|there}!".
 * Unknown/empty placeholders without a fallback are removed.
 */
export function render(template, vars = {}) {
  return template
    .replace(/\{(\w+)(?:\|([^}]*))?\}/g, (_, key, fallback) => {
      const v = vars[key];
      return v !== undefined && v !== null && String(v) !== '' ? String(v) : (fallback ?? '');
    })
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([!?.,])/g, '$1')
    .trim();
}

export const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

export const usesPlaceholder = (rule, key) =>
  [...rule.dm, ...rule.publicReply].some((m) => new RegExp(`\\{${key}(\\||\\})`).test(m));

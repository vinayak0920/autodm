// HTTP routes for hosted mode: pages, sign-in, Instagram connect, the JSON API and Meta webhooks.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifySignature, safeEqual } from '../server.js';
import { validateRules, findRule, render, pick, TRIGGERS } from '../rules.js';
import { signToken, verifyToken, parseCookies, parseSignedRequest, randomId } from './security.js';
import { authorizeUrl, exchangeCode, exchangeUnifiedCode, assignedInstagramAccounts } from './oauth.js';
import { InstagramClient } from '../instagram.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const MAX_BODY = 1024 * 1024;
const SESSION_DAYS = 30;
const COOKIE = 'autodm_session';
const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

const now = () => Math.floor(Date.now() / 1000);
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Public view of an account: never includes the token. */
function publicAccount(a, engine) {
  return {
    id: a.id,
    username: a.username,
    name: a.name || '',
    picture: a.picture || '',
    status: a.status,
    paused: Boolean(a.paused),
    connectedAt: a.connectedAt,
    rules: a.rules || [],
    activeRules: engine.compiledRules(a).filter((r) => r.enabled).length,
    stats: a.stats || { sent: 0, failed: 0 },
    missingPermissions: a.missingPermissions || [],
  };
}

// `background` receives work that continues after the response is sent (webhook processing).
// The long-running server just lets it run; serverless hands it to waitUntil.
export function createCloudServer({ config, store, engine, cipher, log, background = (p) => p }) {
  const base = config.basePath;

  const templates = {};
  const page = (name, vars = {}) => {
    if (!templates[name]) templates[name] = fs.readFileSync(path.join(PUBLIC_DIR, name), 'utf8');
    const all = {
      BASE: base,
      APP_URL: config.appUrl,
      START_URL: config.authMode === 'sso' ? config.ssoStartUrl : `${base}/login`,
      GITHUB_URL: config.githubUrl,
      PUBLIC_URL: config.publicUrl,
      LOGIN_STEP: config.unified
        ? 'Click Connect and log in with your Instagram account on Meta\'s screen, then approve. AutoDM gets access to comments and messages, never your password.'
        : 'Click Connect, log in on instagram.com and approve. AutoDM gets access to comments and messages, never your password.',
      ...vars,
    };
    return templates[name].replace(/\{\{(\w+)\}\}/g, (_, k) => escapeHtml(all[k] ?? ''));
  };

  // Responses
  const send = (res, status, body, type = 'text/plain; charset=utf-8', headers = {}) => {
    res.writeHead(status, { 'Content-Type': type, ...headers });
    res.end(body);
  };
  const html = (res, body, status = 200, headers = {}) =>
    send(res, status, body, 'text/html; charset=utf-8', {
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      ...headers,
    });
  const json = (res, status, data) => send(res, status, JSON.stringify(data), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
  const redirect = (res, location, headers = {}) => {
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...headers });
    res.end();
  };
  const fail = (res, status, message) => json(res, status, { error: message });

  // Sessions
  const cookie = (value, maxAge) =>
    `${COOKIE}=${value}; Path=${base || '/'}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.secureCookies ? '; Secure' : ''}`;
  const startSession = (user) =>
    cookie(signToken({ sub: String(user.sub), email: user.email || '', name: user.name || '', exp: now() + SESSION_DAYS * 86400 }, config.sessionSecret), SESSION_DAYS * 86400);
  const sessionOf = (req) => {
    const s = verifyToken(parseCookies(req.headers.cookie)[COOKIE], config.sessionSecret);
    return s?.sub ? s : null;
  };

  const ownedAccount = (session, id) => {
    const a = store.getAccount(id);
    return a && a.ownerId === session.sub && a.status !== 'disconnected' ? a : null;
  };

  // Route handlers
  async function handleWebhook(req, res, url) {
    if (req.method === 'GET') {
      const q = url.searchParams;
      if (q.get('hub.mode') === 'subscribe' && safeEqual(q.get('hub.verify_token') || '', config.verifyToken)) {
        log.info('Webhook verified by Meta');
        return send(res, 200, q.get('hub.challenge') || '');
      }
      return send(res, 403, 'forbidden');
    }
    if (req.method !== 'POST') return send(res, 405, 'method not allowed');
    let raw;
    try {
      raw = await readBody(req);
    } catch {
      return send(res, 413, 'payload too large');
    }
    if (!verifySignature(raw, req.headers['x-hub-signature-256'], config.appSecret)) {
      log.warn('Rejected webhook with invalid signature');
      return send(res, 401, 'invalid signature');
    }
    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return send(res, 400, 'invalid json');
    }
    send(res, 200, 'EVENT_RECEIVED');
    log.debug('Webhook payload:', JSON.stringify(payload));
    background(engine.handlePayload(payload).catch((err) => log.error('Webhook processing failed:', err)));
  }

  function handleConnect(req, res, session) {
    // The account limit is checked after login, once we know which Instagram account it is.
    const state = signToken({ sub: session.sub, n: randomId(), exp: now() + 600 }, config.sessionSecret);
    return redirect(
      res,
      authorizeUrl({
        appId: config.appId,
        redirectUri: `${config.appUrl}/oauth/callback`,
        state,
        authHost: config.authHost,
        configId: config.loginConfigId,
        fbAuthHost: config.fbAuthHost,
      }),
    );
  }

  async function handleOAuthCallback(req, res, url, session) {
    const q = url.searchParams;
    const state = verifyToken(q.get('state') || '', config.sessionSecret);
    if (!session) return redirect(res, `${base}/`);
    if (!state || state.sub !== session.sub) return redirect(res, `${base}/app?notice=expired`);
    if (q.get('error')) return redirect(res, `${base}/app?notice=cancelled`);
    const code = q.get('code');
    if (!code) return redirect(res, `${base}/app?notice=cancelled`);
    if (config.unified) return handleUnifiedCallback(res, code, session);

    let token;
    try {
      token = await exchangeCode({
        appId: config.appId,
        appSecret: config.appSecret,
        redirectUri: `${config.appUrl}/oauth/callback`,
        code,
        tokenHost: config.tokenHost,
        graphHost: config.apiHost,
      });
    } catch (err) {
      log.error(`Instagram code exchange failed: ${err.message}`);
      return redirect(res, `${base}/app?notice=connect_failed`);
    }

    const ig = new InstagramClient({ apiHost: config.apiHost, apiVersion: config.apiVersion, getToken: () => token.accessToken, log, retryDelayMs: config.retryDelayMs });
    let me;
    try {
      me = await ig.request('GET', 'me', { query: { fields: 'user_id,username,name,profile_picture_url,account_type' } });
    } catch (err) {
      log.error(`Could not read the connected Instagram profile: ${err.message}`);
      return redirect(res, `${base}/app?notice=connect_failed`);
    }
    const id = String(me.user_id || token.userId);
    const owned = store.accountsFor(session.sub).filter((a) => a.id !== id);
    if (owned.length >= config.maxAccountsPerUser) return redirect(res, `${base}/app?notice=limit`);

    let subscribed = true;
    try {
      await ig.subscribe(id);
    } catch (err) {
      subscribed = false;
      log.warn(`@${me.username}: webhook subscription failed: ${err.message}`);
    }

    const granted = token.permissions || [];
    const missing = granted.length ? ['instagram_business_manage_messages', 'instagram_business_manage_comments'].filter((p) => !granted.includes(p)) : [];
    saveConnected(session, { id, username: me.username, name: me.name, picture: me.profile_picture_url, accountType: me.account_type }, token, { subscribed, missing, login: 'instagram' });
    return redirect(res, `${base}/app?notice=${subscribed ? 'connected' : 'connected_unsubscribed'}&account=${encodeURIComponent(id)}`);
  }

  /** Unified login: one login can grant several Instagram accounts; connect each, up to the limit. */
  async function handleUnifiedCallback(res, code, session) {
    const graph = { graphHost: config.apiHost, apiVersion: config.apiVersion };
    let token;
    let granted;
    try {
      token = await exchangeUnifiedCode({ appId: config.appId, appSecret: config.appSecret, redirectUri: `${config.appUrl}/oauth/callback`, code, ...graph });
      granted = await assignedInstagramAccounts({ token: token.accessToken, ...graph });
    } catch (err) {
      log.error(`Meta login failed: ${err.message}`);
      return redirect(res, `${base}/app?notice=connect_failed`);
    }
    if (!granted.length) return redirect(res, `${base}/app?notice=no_account`);

    const ig = new InstagramClient({ apiHost: config.apiHost, apiVersion: config.apiVersion, getToken: () => token.accessToken, log, retryDelayMs: config.retryDelayMs });
    let first;
    for (const g of granted) {
      const owned = store.accountsFor(session.sub).filter((a) => a.id !== g.id);
      if (owned.length >= config.maxAccountsPerUser) break;
      let profile = {};
      try {
        profile = await ig.request('GET', g.id, { query: { fields: 'username,name,profile_picture_url' } });
      } catch (err) {
        log.debug(`Could not read profile of ${g.id}: ${err.message}`);
      }
      let subscribed = true;
      try {
        await ig.subscribe(g.id, 'comments,messages', { json: true });
      } catch (err) {
        subscribed = false;
        log.warn(`@${profile.username || g.username}: webhook subscription failed: ${err.message}`);
      }
      saveConnected(session, { id: g.id, username: profile.username || g.username, name: profile.name, picture: profile.profile_picture_url }, token, {
        subscribed,
        missing: [],
        login: 'unified',
      });
      first ??= { id: g.id, subscribed };
    }
    if (!first) return redirect(res, `${base}/app?notice=limit`);
    return redirect(res, `${base}/app?notice=${first.subscribed ? 'connected' : 'connected_unsubscribed'}&account=${encodeURIComponent(first.id)}`);
  }

  /** Save a freshly connected account, keeping rules and stats when the same owner reconnects. */
  function saveConnected(session, me, token, { subscribed, missing, login }) {
    const id = me.id;
    const existing = store.getAccount(id);
    const same = existing?.ownerId === session.sub;
    const account = {
      ...(existing || {}),
      id,
      ownerId: session.sub,
      ownerEmail: session.email,
      username: me.username || existing?.username || '',
      name: me.name || '',
      picture: me.picture || '',
      accountType: me.accountType || '',
      login,
      fbUserId: token.fbUserId || '',
      token: cipher.encrypt(token.accessToken),
      // null: Unified login tokens do not expire, so the refresh job skips them.
      tokenExpiresAt: token.expiresAt ?? null,
      tokenRefreshedAt: Date.now(),
      status: 'active',
      subscribed,
      missingPermissions: missing,
      connectedAt: same ? existing.connectedAt : Date.now(),
      rules: same ? existing.rules || [] : starterRules(),
      rulesVersion: (existing?.rulesVersion || 0) + 1,
      paused: same ? existing.paused : false,
      stats: same ? existing.stats : { sent: 0, failed: 0 },
    };
    if (existing && !same) {
      // They proved control of this Instagram account by logging in to it; it moves to this Apavin user.
      log.info(`@${account.username} moved to a new owner`);
      store.removeAccount(id);
    }
    store.saveAccount(account);
    engine.forget(id);
    log.info(`@${account.username} connected`);
  }

  function starterRules() {
    return [
      {
        name: 'Comment to DM',
        enabled: false,
        trigger: 'comment',
        match: 'contains',
        keywords: ['link'],
        dm: ['Hey {username|there}! Here is the link you asked for.'],
        link: null,
        publicReply: ['Sent it to your DMs!'],
        cooldownMinutes: 60,
      },
    ];
  }

  function cleanRules(input) {
    if (!Array.isArray(input)) throw new Error('Rules must be a list.');
    if (input.length > config.maxRulesPerAccount) throw new Error(`You can have up to ${config.maxRulesPerAccount} rules per account.`);
    const cleaned = input.map((r) => ({
      name: String(r?.name || '').trim().slice(0, 60),
      enabled: r?.enabled !== false,
      trigger: r?.trigger,
      match: r?.match || 'contains',
      keywords: (Array.isArray(r?.keywords) ? r.keywords : []).map((k) => String(k).trim().slice(0, 50)).filter(Boolean).slice(0, 30),
      posts: (Array.isArray(r?.posts) ? r.posts : []).map(String).filter(Boolean).slice(0, 50),
      dm: (Array.isArray(r?.dm) ? r.dm : [r?.dm]).map((m) => String(m ?? '').trim()).filter(Boolean).slice(0, 5),
      link: r?.link?.url ? { title: String(r.link.title || 'Open link').slice(0, 20), url: String(r.link.url).trim() } : null,
      publicReply: r?.trigger === 'comment' ? (Array.isArray(r?.publicReply) ? r.publicReply : []).map((m) => String(m).trim()).filter(Boolean).slice(0, 5) : [],
      cooldownMinutes: Number(r?.cooldownMinutes ?? 60),
    }));
    cleaned.forEach((r, i) => {
      const label = `"${r.name || `Rule ${i + 1}`}"`;
      if (!['comment', 'dm', 'story_reply', 'story_mention'].includes(r.trigger)) throw new Error(`${label}: pick what it replies to.`);
      if (r.trigger === 'story_mention') r.match = 'any';
      if (!['contains', 'exact', 'any'].includes(r.match)) r.match = 'contains';
      if (r.match !== 'any' && !r.keywords.length) throw new Error(`${label}: add at least one keyword, or choose "every" message.`);
      if (!r.dm.length) throw new Error(`${label}: write the DM it should send.`);
      if (r.dm.some((m) => m.length > 1000)) throw new Error(`${label}: keep each DM under 1000 characters.`);
      const raw = input[i]?.link;
      if (raw && !r.link) throw new Error(`${label}: add the link, or switch the link button off.`);
      if (r.link && !/^https?:\/\/[^\s.]+\.[^\s]+$/i.test(r.link.url)) throw new Error(`${label}: the link must be a full web address starting with https://`);
      if (r.trigger === 'comment' && input[i]?._pickPosts && !r.posts.length) throw new Error(`${label}: pick at least one post, or choose all posts.`);
      if (![0, 10, 60, 360, 1440, 10080].includes(r.cooldownMinutes) && !(r.cooldownMinutes >= 0 && r.cooldownMinutes <= 43200)) r.cooldownMinutes = 60;
    });
    // Name clashes are common when duplicating a rule; number them instead of failing.
    const seen = new Map();
    cleaned.forEach((r, i) => {
      if (!r.name) r.name = `Rule ${i + 1}`;
      const n = seen.get(r.name) || 0;
      seen.set(r.name, n + 1);
      if (n) r.name = `${r.name} (${n + 1})`;
    });
    // Throws a readable message on anything Meta or the engine would reject.
    validateRules({ rules: cleaned.map((r) => ({ ...r, link: r.link || undefined, publicReply: r.publicReply.length ? r.publicReply : undefined })) });
    return cleaned;
  }

  async function handleApi(req, res, url, session) {
    if (!session) return fail(res, 401, 'Please sign in again.');
    // Simple CSRF guard: browsers will not send this header cross-site without CORS approval.
    if (req.method !== 'GET' && req.headers['x-autodm'] !== '1') return fail(res, 403, 'Request blocked.');

    const parts = url.pathname.slice(`${base}/api/`.length).split('/').filter(Boolean);
    let body = {};
    if (req.method === 'POST' || req.method === 'PUT') {
      try {
        const raw = await readBody(req);
        body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      } catch {
        return fail(res, 400, 'That request could not be read.');
      }
    }

    if (parts[0] === 'me' && req.method === 'GET') {
      return json(res, 200, {
        user: { email: session.email, name: session.name },
        accounts: store.accountsFor(session.sub).map((a) => publicAccount(a, engine)),
        limits: { accounts: config.maxAccountsPerUser, rules: config.maxRulesPerAccount, sendsPerHour: config.maxSendsPerHour },
        authMode: config.authMode,
        // Unified login opens Meta's dialog on facebook.com, which continues as whoever is
        // signed in to Facebook in that browser; the connect page explains how to switch.
        unifiedLogin: config.unified,
        githubUrl: config.githubUrl,
      });
    }

    if (parts[0] !== 'accounts' || !parts[1]) return fail(res, 404, 'Not found.');
    const account = ownedAccount(session, parts[1]);
    if (!account) return fail(res, 404, 'That Instagram account is not connected to your login.');
    const action = parts[2] || '';

    if (action === 'rules' && req.method === 'PUT') {
      let rules;
      try {
        rules = cleanRules(body.rules);
      } catch (err) {
        return fail(res, 400, err.message);
      }
      account.rules = rules;
      account.rulesVersion = (account.rulesVersion || 0) + 1;
      store.saveAccount(account);
      return json(res, 200, { account: publicAccount(account, engine) });
    }

    if (action === 'pause' && req.method === 'POST') {
      account.paused = Boolean(body.paused);
      store.saveAccount(account);
      return json(res, 200, { account: publicAccount(account, engine) });
    }

    if (action === 'test' && req.method === 'POST') {
      // Test against whatever is on screen; skip rules that are still half written.
      const input = Array.isArray(body.rules) ? body.rules : account.rules || [];
      const rules = [];
      for (const r of input.slice(0, config.maxRulesPerAccount)) {
        try {
          rules.push(validateRules({ rules: cleanRules([{ ...r, _pickPosts: false, posts: [] }]).map((x) => ({ ...x, link: x.link || undefined })) })[0]);
        } catch {}
      }
      const trigger = TRIGGERS.includes(body.trigger) ? body.trigger : 'comment';
      const rule = findRule(rules, { trigger, text: String(body.text || ''), mediaId: body.mediaId });
      if (!rule) return json(res, 200, { match: null });
      const vars = { username: 'yourfollower', name: 'Your Follower' };
      return json(res, 200, {
        match: {
          rule: rule.name,
          dm: render(pick(rule.dm), vars),
          link: rule.link,
          publicReply: rule.publicReply.length ? render(pick(rule.publicReply), vars) : null,
          enabled: rule.enabled,
        },
      });
    }

    if (action === 'activity' && req.method === 'GET') {
      return json(res, 200, { events: store.activityFor(account.id) });
    }

    if (action === 'media' && req.method === 'GET') {
      try {
        const data = await engine.clientFor(account, { dryRun: false }).listMedia(30, config.unified ? account.id : 'me');
        const media = (data.data || []).map((m) => ({
          id: m.id,
          caption: (m.caption || '').slice(0, 120),
          type: m.media_product_type === 'REELS' ? 'Reel' : m.media_type === 'CAROUSEL_ALBUM' ? 'Carousel' : m.media_type === 'VIDEO' ? 'Video' : 'Post',
          thumb: m.thumbnail_url || (m.media_type !== 'VIDEO' ? m.media_url : '') || '',
          permalink: m.permalink,
          timestamp: m.timestamp,
        }));
        return json(res, 200, { media });
      } catch (err) {
        log.warn(`@${account.username}: could not list posts: ${err.message}`);
        if (engine.isAuthError(err)) {
          account.status = 'reconnect';
          store.saveAccount(account);
        }
        return fail(res, 502, 'Instagram did not return your posts just now. Try again in a minute.');
      }
    }

    if (action === '' && req.method === 'DELETE') {
      try {
        await engine.clientFor(account, { dryRun: false }).unsubscribe(account.id);
      } catch (err) {
        log.debug(`@${account.username}: unsubscribe failed: ${err.message}`);
      }
      store.removeAccount(account.id);
      engine.forget(account.id);
      log.info(`@${account.username} disconnected by owner`);
      return json(res, 200, { ok: true });
    }

    return fail(res, 404, 'Not found.');
  }

  /** Meta calls these when someone removes the app or asks for their data to be deleted. */
  async function handleMeta(req, res, url) {
    const kind = url.pathname.slice(`${base}/meta/`.length);
    if (kind === 'deletion-status' && req.method === 'GET') {
      const code = url.searchParams.get('code') || '';
      const rec = store.getDeletion(code);
      return html(res, page('status.html', {
        TITLE: rec ? 'Your data has been deleted' : 'Request not found',
        BODY: rec ? `Request ${code}, completed ${new Date(rec.at).toUTCString()}. AutoDM no longer holds the Instagram token, rules or activity for that account.` : 'Check the link Meta gave you, or write to sales@apavin.com.',
      }));
    }
    if (req.method !== 'POST') return send(res, 405, 'method not allowed');
    const raw = (await readBody(req).catch(() => Buffer.alloc(0))).toString('utf8');
    const data = parseSignedRequest(new URLSearchParams(raw).get('signed_request'), config.appSecret);
    if (!data?.user_id) return send(res, 400, 'bad signed_request');
    const id = String(data.user_id);
    // Instagram login sends the Instagram account id; Unified login sends the person's Facebook user id.
    for (const account of store.allAccounts().filter((a) => a.id === id || (a.fbUserId && a.fbUserId === id))) {
      store.removeAccount(account.id);
      engine.forget(account.id);
      log.info(`@${account.username} removed by Meta ${kind} callback`);
    }
    if (kind === 'deauthorize') return send(res, 200, 'ok');
    if (kind === 'data-deletion') {
      const code = randomId(8);
      store.saveDeletion(code, { at: Date.now(), igUserId: id });
      return json(res, 200, { url: `${config.appUrl}/meta/deletion-status?code=${code}`, confirmation_code: code });
    }
    return send(res, 404, 'not found');
  }

  function serveAsset(res, rel) {
    const file = path.join(PUBLIC_DIR, 'assets', path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(path.join(PUBLIC_DIR, 'assets'))) return send(res, 404, 'not found');
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, 'not found');
      send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream', { 'Cache-Control': 'public, max-age=86400' });
    });
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return send(res, 400, 'bad request');
    }
    const p = url.pathname;
    try {
      if (p === '/health' || p === `${base}/health`) return send(res, 200, 'ok');
      if (base && !(p === base || p.startsWith(`${base}/`))) {
        return p === '/' ? redirect(res, `${base}/`) : send(res, 404, 'not found');
      }
      const sub = p.slice(base.length) || '/';
      const session = sessionOf(req);

      if (sub.startsWith('/assets/')) return serveAsset(res, sub.slice('/assets/'.length));
      if (sub === '/webhook') return handleWebhook(req, res, url);
      if (sub.startsWith('/meta/')) return handleMeta(req, res, url);
      if (sub.startsWith('/api/')) return handleApi(req, res, url, session);

      if (sub === '/' && req.method === 'GET') return html(res, page('landing.html', { SIGNED_IN: session ? 'true' : '' }));
      if (sub === '/app' && req.method === 'GET') {
        if (!session) return redirect(res, config.authMode === 'sso' ? config.ssoStartUrl : `${base}/login`);
        return html(res, page('app.html'));
      }
      if (sub === '/connect' && req.method === 'GET') {
        if (!session) return redirect(res, config.authMode === 'sso' ? config.ssoStartUrl : `${base}/login`);
        return handleConnect(req, res, session);
      }
      if (sub === '/oauth/callback' && req.method === 'GET') return handleOAuthCallback(req, res, url, session);

      if (sub === '/sso' && req.method === 'GET' && config.authMode === 'sso') {
        const t = verifyToken(url.searchParams.get('token') || '', config.ssoSecret);
        const fresh = t?.sub && t.exp && t.exp - now() <= 600;
        const jti = (url.searchParams.get('token') || '').split('.')[1];
        if (!fresh || !(await store.claimOnce(`sso:${jti}`, t.exp * 1000))) return redirect(res, config.ssoStartUrl);
        return redirect(res, `${base}/app`, { 'Set-Cookie': startSession(t) });
      }

      if (sub === '/start' && config.authMode === 'sso') {
        // The host site (apavin.com) should answer /autodm/start itself. Reaching here means it does not.
        return html(res, page('status.html', { TITLE: 'Sign-in is not set up yet', BODY: 'The host site needs the /autodm/start route that hands the signed-in user to AutoDM. See the README section "Hosting it behind your own login".' }), 503);
      }

      if (sub === '/login' && config.authMode === 'password') {
        if (req.method === 'GET') return html(res, page('login.html', { ERROR: '' }));
        if (req.method === 'POST') {
          const raw = (await readBody(req)).toString('utf8');
          const pw = new URLSearchParams(raw).get('password') || '';
          if (!safeEqual(pw, config.adminPassword)) return html(res, page('login.html', { ERROR: 'That password is not right.' }), 401);
          return redirect(res, `${base}/app`, { 'Set-Cookie': startSession({ sub: 'admin', name: 'Admin' }) });
        }
      }

      if (sub === '/logout' && req.method === 'POST') {
        return redirect(res, `${base}/`, { 'Set-Cookie': cookie('', 0) });
      }

      return html(res, page('status.html', { TITLE: 'Page not found', BODY: 'This AutoDM page does not exist.' }), 404);
    } catch (err) {
      log.error(`Request ${req.method} ${p} failed:`, err);
      if (!res.headersSent) {
        if (p.includes('/api/')) return fail(res, 500, 'Something went wrong on our side. Try again in a minute.');
        return html(res, page('status.html', { TITLE: 'Something went wrong', BODY: 'Try again in a minute.' }), 500);
      }
    }
  });
  return server;
}

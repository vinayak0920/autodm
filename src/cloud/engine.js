// Runs the same rules engine as self-hosted mode, once per connected Instagram account.
import { InstagramClient, GraphError } from '../instagram.js';
import { SendQueue } from '../queue.js';
import { createHandler } from '../handler.js';
import { validateRules } from '../rules.js';

const DAY = 24 * 60 * 60 * 1000;

/** Codes Meta returns when a token no longer works and the person has to connect again. */
const isAuthError = (err) => err instanceof GraphError && (err.details?.code === 190 || err.status === 401);

export function createEngine({ config, store, cipher, log }) {
  const runtimes = new Map(); // account id -> { handler, ig, rulesVersion, rules }

  const clientFor = (account, { dryRun = config.dryRun } = {}) =>
    new InstagramClient({
      apiHost: config.apiHost,
      apiVersion: config.apiVersion,
      getToken: () => cipher.decrypt(store.getAccount(account.id)?.token || account.token),
      dryRun,
      log,
      retryDelayMs: config.retryDelayMs,
    });

  function compiledRules(account) {
    try {
      return validateRules({ rules: account.rules || [] });
    } catch (err) {
      log.warn(`@${account.username}: saved rules are invalid (${err.message}); nothing will be sent until they are fixed`);
      return [];
    }
  }

  function runtimeFor(account) {
    let rt = runtimes.get(account.id);
    if (rt && rt.rulesVersion === account.rulesVersion) return rt;
    const rules = compiledRules(account);
    const ig = rt?.ig || clientFor(account);
    const queue = rt?.queue || new SendQueue({ maxPerHour: config.maxSendsPerHour, log });
    const handler = createHandler({
      config: { igUserId: account.id },
      getRules: () => rules,
      ig,
      store: store.stateFor(account.id),
      queue,
      log,
      self: { id: account.id, username: account.username },
      onEvent: (e) => recordEvent(account.id, e),
    });
    rt = { handler, ig, queue, rules, rulesVersion: account.rulesVersion };
    runtimes.set(account.id, rt);
    return rt;
  }

  function recordEvent(accountId, e) {
    const account = store.getAccount(accountId);
    if (!account) return;
    const text = typeof e.text === 'string' ? e.text.slice(0, 140) : undefined;
    store.addActivity(accountId, { at: e.at, type: e.type, rule: e.rule, trigger: e.trigger, who: e.who, text, error: e.error });
    // Patched field by field: a full save here could undo rules the owner saved a moment ago.
    const inc = {};
    if (e.type === 'sent') inc['stats.sent'] = 1;
    if (e.type === 'failed') inc['stats.failed'] = 1;
    const set = { 'stats.lastEventAt': e.at };
    if (e.code === 190) {
      set.status = 'reconnect';
      log.warn(`@${account.username}: Instagram token stopped working; marked for reconnect`);
    }
    store.patchAccount(accountId, { inc, set });
  }

  /** Webhook payload from Meta, possibly with entries for several accounts. */
  async function handlePayload(payload) {
    if (payload?.object !== 'instagram') return;
    const jobs = [];
    for (const entry of payload.entry || []) {
      const account = store.getAccount(String(entry.id));
      if (!account) {
        log.debug(`Webhook for unknown account ${entry.id}, ignoring`);
        continue;
      }
      if (account.status !== 'active' || account.paused) continue;
      const { handler } = runtimeFor(account);
      jobs.push(handler({ object: 'instagram', entry: [entry] }));
    }
    await Promise.allSettled(jobs);
  }

  /** Called after rules change or the account is reconnected. */
  function reset(accountId) {
    const rt = runtimes.get(accountId);
    if (rt) runtimes.set(accountId, { ...rt, rulesVersion: -1 });
  }

  function forget(accountId) {
    runtimes.delete(accountId);
  }

  /** Long-lived tokens last 60 days; refresh weekly so they never lapse while the account is in use. */
  async function refreshTokens() {
    for (const account of store.allAccounts()) {
      if (account.status !== 'active' || !account.token) continue;
      if (account.login === 'unified' || account.tokenExpiresAt === null) continue; // Unified login tokens do not expire
      if (Date.now() - (account.tokenRefreshedAt || 0) < 7 * DAY) continue;
      try {
        const ig = clientFor(account, { dryRun: false });
        const res = await ig.refreshToken(cipher.decrypt(account.token));
        if (res?.access_token) {
          store.patchAccount(account.id, {
            set: {
              token: cipher.encrypt(res.access_token),
              tokenRefreshedAt: Date.now(),
              tokenExpiresAt: Date.now() + (Number(res.expires_in) || 60 * 86400) * 1000,
            },
          });
          log.info(`@${account.username}: token refreshed`);
        }
      } catch (err) {
        if (isAuthError(err)) {
          store.patchAccount(account.id, { set: { status: 'reconnect' } });
          log.warn(`@${account.username}: token refresh refused, marked for reconnect`);
        } else {
          log.debug(`@${account.username}: token refresh skipped: ${err.message}`);
        }
      }
    }
  }

  return { handlePayload, reset, forget, refreshTokens, clientFor, compiledRules, isAuthError };
}

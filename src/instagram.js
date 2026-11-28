// Minimal client for the official Instagram API (Instagram Login / graph.instagram.com).

export class GraphError extends Error {
  constructor(message, status, details) {
    super(message);
    this.name = 'GraphError';
    this.status = status;
    this.details = details;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class InstagramClient {
  /**
   * @param {object} opts
   * @param {string} opts.apiHost     e.g. https://graph.instagram.com
   * @param {string} opts.apiVersion  e.g. v23.0
   * @param {() => string} opts.getToken
   * @param {boolean} [opts.dryRun]   log instead of sending
   * @param {object} opts.log
   */
  constructor({ apiHost, apiVersion, getToken, dryRun = false, log, retryDelayMs = 1000 }) {
    this.apiHost = apiHost.replace(/\/$/, '');
    this.apiVersion = apiVersion;
    this.getToken = getToken;
    this.dryRun = dryRun;
    this.log = log;
    this.retryDelayMs = retryDelayMs;
  }

  async request(method, path, { body, query, versioned = true, auth = true } = {}) {
    const base = versioned ? `${this.apiHost}/${this.apiVersion}` : this.apiHost;
    const url = new URL(`${base}/${path.replace(/^\//, '')}`);
    for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);

    const headers = {};
    if (auth) headers.Authorization = `Bearer ${this.getToken()}`;
    if (body) headers['Content-Type'] = 'application/json';

    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(this.retryDelayMs * 2 ** (attempt - 1));
      let res;
      try {
        res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
      } catch (err) {
        lastError = err; // network error: retry
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok) return data;
      const err = new GraphError(data?.error?.message || `HTTP ${res.status}`, res.status, data?.error);
      if (res.status === 429 || res.status >= 500) {
        lastError = err;
        continue;
      }
      throw err;
    }
    throw lastError;
  }

  post(path, body) {
    if (this.dryRun) {
      this.log.info(`[dry-run] POST ${path} ${JSON.stringify(body)}`);
      return Promise.resolve({ dry_run: true });
    }
    return this.request('POST', path, { body });
  }

  /** The logged-in professional account: { user_id, username }. */
  getMe() {
    return this.request('GET', 'me', { query: { fields: 'user_id,username' } });
  }

  /** Profile of someone who messaged you (needs an open conversation). */
  getUserProfile(igsid) {
    return this.request('GET', igsid, { query: { fields: 'username,name' } });
  }

  /**
   * Send a DM. `recipient` is { comment_id } for a private reply to a comment,
   * or { id } for someone who messaged you.
   * With a link, tries a button message first and falls back to plain text.
   */
  async sendMessage(accountId, recipient, { text, link }) {
    const path = `${accountId}/messages`;
    if (link) {
      try {
        return await this.post(path, {
          recipient,
          message: {
            attachment: {
              type: 'template',
              payload: {
                template_type: 'button',
                text,
                buttons: [{ type: 'web_url', url: link.url, title: link.title }],
              },
            },
          },
        });
      } catch (err) {
        if (!(err instanceof GraphError) || err.status !== 400) throw err;
        this.log.warn(`Button message rejected (${err.message}); sending plain text instead.`);
      }
      text = `${text}\n\n${link.url}`;
    }
    return this.post(path, { recipient, message: { text } });
  }

  /** Public reply under a comment. Returns { id } of the new comment. */
  replyToComment(commentId, message) {
    return this.post(`${commentId}/replies`, { message });
  }

  /**
   * Recent posts and reels of the connected account, for picking which posts a rule runs on.
   * Pass the account id on Unified login, where the token belongs to a system user and /me is not the account.
   */
  listMedia(limit = 24, owner = 'me') {
    return this.request('GET', `${owner}/media`, {
      query: { fields: 'id,caption,media_type,media_product_type,thumbnail_url,media_url,permalink,timestamp', limit: String(limit) },
    });
  }

  /**
   * Ask Meta to send this account's comment and message webhooks to the app.
   * Unified login (graph.facebook.com) takes the fields as a JSON list in the body.
   */
  subscribe(accountId, fields = 'comments,messages', { json = false } = {}) {
    if (json) return this.request('POST', `${accountId}/subscribed_apps`, { body: { subscribed_fields: fields.split(',') } });
    return this.request('POST', `${accountId}/subscribed_apps`, { query: { subscribed_fields: fields } });
  }

  unsubscribe(accountId) {
    return this.request('DELETE', `${accountId}/subscribed_apps`);
  }

  /** Exchange a long-lived token (≥24h old) for a fresh 60-day one. */
  refreshToken(token) {
    return this.request('GET', 'refresh_access_token', {
      versioned: false,
      auth: false,
      query: { grant_type: 'ig_refresh_token', access_token: token },
    });
  }
}

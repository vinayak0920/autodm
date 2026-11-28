// The official OAuth flows; people log in on Meta's own pages and we never see their password.
// - Business Login for Instagram (instagram.com, graph.instagram.com): Meta apps made before
//   late October 2026.
// - Unified login (Facebook Login for Business with a configuration, graph.facebook.com): the
//   only option Meta gives newer apps. The configuration carries the permissions and the
//   Instagram account the person picks, and the token it returns does not expire.
import { GraphError } from '../instagram.js';

export const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
export const UNIFIED_PERMISSIONS = ['instagram_basic', 'instagram_manage_messages', 'instagram_manage_comments'];

export function authorizeUrl({ appId, redirectUri, state, authHost = 'https://www.instagram.com', configId, fbAuthHost = 'https://www.facebook.com' }) {
  if (configId) {
    // Same parameters as the login URL Meta's dashboard generates for the configuration.
    const u = new URL(`${fbAuthHost}/dialog/oauth`);
    u.searchParams.set('client_id', appId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('config_id', configId);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('override_default_response_type', 'true');
    u.searchParams.set('state', state);
    return u.toString();
  }
  const u = new URL(`${authHost}/oauth/authorize`);
  u.searchParams.set('client_id', appId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', SCOPES.join(','));
  u.searchParams.set('state', state);
  u.searchParams.set('enable_fb_login', '0');
  u.searchParams.set('force_reauth', 'true');
  return u.toString();
}

async function readJson(res) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = data?.error;
    const msg = (typeof e === 'object' ? e?.message : data?.error_message || e) || `HTTP ${res.status}`;
    throw new GraphError(msg, res.status, typeof e === 'object' ? e : data);
  }
  return data;
}

/**
 * Turns the ?code from the redirect into a 60-day token.
 * Returns { accessToken, expiresAt, userId, permissions }.
 */
export async function exchangeCode({ appId, appSecret, redirectUri, code, tokenHost = 'https://api.instagram.com', graphHost = 'https://graph.instagram.com' }) {
  const form = new URLSearchParams({
    client_id: appId,
    client_secret: appSecret,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
    code: String(code).replace(/#_$/, ''),
  });
  const short = await readJson(
    await fetch(`${tokenHost}/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    }),
  );
  // Newer responses wrap it in data[]; older ones are flat.
  const first = Array.isArray(short.data) ? short.data[0] : short;
  if (!first?.access_token) throw new Error('Instagram did not return an access token');

  const u = new URL(`${graphHost}/access_token`);
  u.searchParams.set('grant_type', 'ig_exchange_token');
  u.searchParams.set('client_secret', appSecret);
  u.searchParams.set('access_token', first.access_token);
  const long = await readJson(await fetch(u));

  const permissions = typeof first.permissions === 'string' ? first.permissions.split(',') : first.permissions || [];
  return {
    accessToken: long.access_token,
    expiresAt: Date.now() + (Number(long.expires_in) || 60 * 86400) * 1000,
    userId: first.user_id ? String(first.user_id) : '',
    permissions,
  };
}

/**
 * Unified login: the code becomes a business system-user token that does not expire.
 * Returns { accessToken, expiresAt: null, fbUserId }. fbUserId is the person's Facebook user id,
 * which is what Meta's deauthorize and data deletion callbacks send.
 */
export async function exchangeUnifiedCode({ appId, appSecret, redirectUri, code, graphHost = 'https://graph.facebook.com', apiVersion = 'v23.0' }) {
  const u = new URL(`${graphHost}/${apiVersion}/oauth/access_token`);
  u.searchParams.set('client_id', appId);
  u.searchParams.set('client_secret', appSecret);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('code', String(code).replace(/#_$/, ''));
  const data = await readJson(await fetch(u));
  if (!data.access_token) throw new Error('Meta did not return an access token');

  let fbUserId = '';
  try {
    const d = new URL(`${graphHost}/${apiVersion}/debug_token`);
    d.searchParams.set('input_token', data.access_token);
    d.searchParams.set('access_token', `${appId}|${appSecret}`);
    const info = await readJson(await fetch(d));
    fbUserId = info?.data?.user_id ? String(info.data.user_id) : '';
  } catch {
    // Only used to match Meta's deauthorize callback; connecting still works without it.
  }
  return { accessToken: data.access_token, expiresAt: null, fbUserId };
}

/** Unified login: the Instagram accounts the person granted, as [{ id, username }]. */
export async function assignedInstagramAccounts({ token, graphHost = 'https://graph.facebook.com', apiVersion = 'v23.0' }) {
  const u = new URL(`${graphHost}/${apiVersion}/me/assigned_instagram_accounts`);
  u.searchParams.set('fields', 'id,username');
  u.searchParams.set('limit', '50');
  const data = await readJson(await fetch(u, { headers: { Authorization: `Bearer ${token}` } }));
  return (data.data || []).filter((a) => a?.id).map((a) => ({ id: String(a.id), username: a.username || '' }));
}

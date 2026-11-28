// "Business Login for Instagram": the official OAuth flow. People log in on instagram.com and
// approve the permissions; we never see their password.
import { GraphError } from '../instagram.js';

export const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];

export function authorizeUrl({ appId, redirectUri, state, authHost = 'https://www.instagram.com' }) {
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

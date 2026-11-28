// Signed tokens (sessions, SSO hand-off, OAuth state) and encryption of Instagram tokens at rest.
import crypto from 'node:crypto';

const b64 = (buf) => Buffer.from(buf).toString('base64url');

export function signToken(payload, secret) {
  const body = b64(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

/** Returns the payload, or null when the signature is wrong or `exp` (unix seconds) has passed. */
export function verifyToken(token, secret) {
  if (typeof token !== 'string' || !secret) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

/** AES-256-GCM. The key can be any string; it is stretched with SHA-256. */
export function createCipher(secret) {
  const key = crypto.createHash('sha256').update(String(secret)).digest();
  return {
    encrypt(text) {
      if (!text) return '';
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
      return `v1:${b64(iv)}:${b64(c.getAuthTag())}:${b64(enc)}`;
    },
    decrypt(value) {
      if (!value) return '';
      const [v, iv, tag, enc] = String(value).split(':');
      if (v !== 'v1') throw new Error('Unknown token format');
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      d.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([d.update(Buffer.from(enc, 'base64url')), d.final()]).toString('utf8');
    },
  };
}

/** Parse Meta's signed_request (deauthorize and data deletion callbacks). */
export function parseSignedRequest(signed, appSecret) {
  if (typeof signed !== 'string' || !signed.includes('.')) return null;
  const [sig, body] = signed.split('.', 2);
  const expected = crypto.createHmac('sha256', appSecret).update(body).digest();
  const given = Buffer.from(sig.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export const randomId = (bytes = 9) => crypto.randomBytes(bytes).toString('base64url');

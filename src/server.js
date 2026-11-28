// HTTP server: webhook verification (GET) and signed event delivery (POST).
import http from 'node:http';
import crypto from 'node:crypto';

const MAX_BODY = 1024 * 1024;

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** Meta signs every webhook body with your app secret (X-Hub-Signature-256: sha256=<hex>). */
export function verifySignature(rawBody, header, appSecret) {
  if (typeof header !== 'string' || !header.startsWith('sha256=') || !appSecret) return false;
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return safeEqual(header.slice(7).toLowerCase(), expected);
}

export function sign(rawBody, appSecret) {
  return 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
}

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

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(body);
}

export function createServer({ config, onPayload, log }) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/' || url.pathname === '/health') return send(res, 200, 'ok');
    if (url.pathname !== '/webhook') return send(res, 404, 'not found');

    if (req.method === 'GET') {
      const q = url.searchParams;
      if (q.get('hub.mode') === 'subscribe' && safeEqual(q.get('hub.verify_token') || '', config.verifyToken)) {
        log.info('Webhook verified by Meta');
        return send(res, 200, q.get('hub.challenge') || '');
      }
      log.warn('Webhook verification failed: verify token does not match WEBHOOK_VERIFY_TOKEN');
      return send(res, 403, 'forbidden');
    }

    if (req.method === 'POST') {
      let raw;
      try {
        raw = await readBody(req);
      } catch {
        return send(res, 413, 'payload too large');
      }
      if (!verifySignature(raw, req.headers['x-hub-signature-256'], config.appSecret)) {
        log.warn('Rejected webhook with invalid signature (check IG_APP_SECRET)');
        return send(res, 401, 'invalid signature');
      }
      let payload;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        return send(res, 400, 'invalid json');
      }
      // Acknowledge fast; Meta retries (and eventually disables) slow webhooks.
      send(res, 200, 'EVENT_RECEIVED');
      log.debug('Webhook payload:', JSON.stringify(payload));
      Promise.resolve()
        .then(() => onPayload(payload))
        .catch((err) => log.error('Webhook processing failed:', err));
      return;
    }

    res.setHeader('Allow', 'GET, POST');
    return send(res, 405, 'method not allowed');
  });
}

import fs from 'node:fs';
import path from 'node:path';
import { validateRules } from './rules.js';

/** Load KEY=value lines from a .env file without overriding real environment variables. */
export function loadDotEnv(file = '.env', env = process.env) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let value = m[2];
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    if (env[m[1]] === undefined) env[m[1]] = value;
  }
}

export function loadConfig(env = process.env) {
  const config = {
    port: Number(env.PORT) || 3000,
    accessToken: env.IG_ACCESS_TOKEN || '',
    appSecret: env.IG_APP_SECRET || '',
    verifyToken: env.WEBHOOK_VERIFY_TOKEN || '',
    igUserId: env.IG_USER_ID || '',
    apiHost: (env.GRAPH_API_HOST || 'https://graph.instagram.com').replace(/\/$/, ''),
    apiVersion: env.GRAPH_API_VERSION || 'v23.0',
    rulesFile: path.resolve(env.RULES_FILE || 'rules.json'),
    dataDir: path.resolve(env.DATA_DIR || 'data'),
    dryRun: env.DRY_RUN === 'true',
    autoRefreshToken: env.AUTO_REFRESH_TOKEN !== 'false',
    maxSendsPerHour: Number(env.MAX_SENDS_PER_HOUR) || 600,
  };

  const missing = [];
  if (!config.verifyToken) missing.push('WEBHOOK_VERIFY_TOKEN');
  if (!config.appSecret) missing.push('IG_APP_SECRET');
  if (!config.accessToken && !config.dryRun) missing.push('IG_ACCESS_TOKEN');
  if (missing.length) {
    throw new Error(`Missing required settings: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`);
  }
  return config;
}

export function loadRules(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`Rules file not found: ${file}\nCopy rules.example.json to rules.json to get started.`);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${path.basename(file)} is not valid JSON: ${err.message}`);
  }
  return validateRules(raw);
}

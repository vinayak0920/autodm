import path from 'node:path';

const bool = (v, d) => (v === undefined || v === '' ? d : v === 'true');

export function loadCloudConfig(env = process.env) {
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, '');
  let basePath = (env.BASE_PATH ?? '/autodm').trim();
  if (basePath === '/') basePath = '';
  if (basePath && !basePath.startsWith('/')) basePath = `/${basePath}`;
  basePath = basePath.replace(/\/$/, '');

  const authMode = env.AUTH_MODE || (env.SSO_SECRET ? 'sso' : 'password');
  // Meta apps created since late October 2026 only offer Unified login (Facebook Login for
  // Business with a configuration). Its configuration id switches the connect flow and the
  // Graph host; without it AutoDM uses Business Login for Instagram, as older apps can.
  const loginConfigId = (env.IG_LOGIN_CONFIG_ID || env.META_LOGIN_CONFIG_ID || '').trim();
  const unified = Boolean(loginConfigId);
  const config = {
    port: env.PORT !== undefined && env.PORT !== '' ? Number(env.PORT) : 3000,
    publicUrl,
    basePath,
    appUrl: `${publicUrl}${basePath}`,
    appId: env.IG_APP_ID || '',
    appSecret: env.IG_APP_SECRET || '',
    verifyToken: env.WEBHOOK_VERIFY_TOKEN || '',
    sessionSecret: env.SESSION_SECRET || '',
    encryptionKey: env.ENCRYPTION_KEY || env.SESSION_SECRET || '',
    authMode,
    ssoSecret: env.SSO_SECRET || '',
    ssoStartUrl: env.SSO_START_URL || `${publicUrl}${basePath}/start`,
    adminPassword: env.ADMIN_PASSWORD || '',
    mongoUri: env.MONGODB_URI || '',
    mongoDb: env.MONGODB_DB || 'autodm',
    dataDir: path.resolve(env.DATA_DIR || 'data'),
    maxAccountsPerUser: Number(env.MAX_ACCOUNTS_PER_USER) || 3,
    maxRulesPerAccount: Number(env.MAX_RULES_PER_ACCOUNT) || 25,
    // Meta caps automated Instagram DMs per account per hour; stay under it.
    maxSendsPerHour: Number(env.MAX_SENDS_PER_HOUR) || 190,
    dryRun: bool(env.DRY_RUN, false),
    loginConfigId,
    unified,
    apiHost: (env.GRAPH_API_HOST || (unified ? 'https://graph.facebook.com' : 'https://graph.instagram.com')).replace(/\/$/, ''),
    fbAuthHost: (env.FB_AUTH_HOST || 'https://www.facebook.com').replace(/\/$/, ''),
    apiVersion: env.GRAPH_API_VERSION || 'v23.0',
    authHost: (env.IG_AUTH_HOST || 'https://www.instagram.com').replace(/\/$/, ''),
    tokenHost: (env.IG_TOKEN_HOST || 'https://api.instagram.com').replace(/\/$/, ''),
    githubUrl: env.GITHUB_URL || 'https://github.com/vinayak0920/autodm',
    secureCookies: publicUrl.startsWith('https://'),
    retryDelayMs: Number(env.RETRY_DELAY_MS) || 1000,
  };

  const missing = [];
  for (const [key, val] of [
    ['IG_APP_ID', config.appId],
    ['IG_APP_SECRET', config.appSecret],
    ['WEBHOOK_VERIFY_TOKEN', config.verifyToken],
    ['SESSION_SECRET', config.sessionSecret],
  ]) {
    if (!val) missing.push(key);
  }
  if (authMode === 'sso' && !config.ssoSecret) missing.push('SSO_SECRET');
  if (authMode === 'password' && !config.adminPassword) missing.push('ADMIN_PASSWORD');
  if (!['sso', 'password'].includes(authMode)) throw new Error('AUTH_MODE must be "sso" or "password".');
  if (missing.length) throw new Error(`Missing required settings for hosted mode: ${missing.join(', ')}. See .env.cloud.example.`);
  if (config.sessionSecret.length < 24) throw new Error('SESSION_SECRET must be at least 24 characters.');
  return config;
}

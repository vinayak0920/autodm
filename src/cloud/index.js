#!/usr/bin/env node
// Hosted mode: many people connect their own Instagram accounts through Instagram login.
import { loadDotEnv } from '../config.js';
import { createLogger } from '../log.js';
import { createCloudApp } from './app.js';

loadDotEnv(process.env.ENV_FILE || '.env');
const log = createLogger();

let app;
try {
  app = await createCloudApp({ log });
} catch (err) {
  log.error(err.message);
  process.exit(1);
}
const port = await app.start();
log.info(`AutoDM hosted mode on port ${port}, storage: ${app.storageName}`);
log.info(`Open ${app.config.appUrl}/  ·  Webhook: ${app.config.appUrl}/webhook  ·  OAuth redirect: ${app.config.appUrl}/oauth/callback`);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    log.info('Shutting down…');
    await app.stop();
    process.exit(0);
  });
}

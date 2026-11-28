#!/usr/bin/env node
import fs from 'node:fs';
import { loadDotEnv, loadConfig, loadRules } from './config.js';
import { createLogger } from './log.js';
import { createApp } from './app.js';

loadDotEnv();
const log = createLogger();

let config, rules;
try {
  config = loadConfig();
  rules = loadRules(config.rulesFile);
} catch (err) {
  log.error(err.message);
  process.exit(1);
}

const app = createApp({ config, rules, log });

// Edit rules.json while running: changes are picked up automatically.
fs.watchFile(config.rulesFile, { interval: 2000 }, () => {
  try {
    const next = loadRules(config.rulesFile);
    app.setRules(next);
    log.info(`Reloaded ${next.length} rule(s) from ${config.rulesFile}`);
  } catch (err) {
    log.error(`Kept previous rules, new file is invalid: ${err.message}`);
  }
});

const port = await app.start();
log.info(`insta-autodm listening on port ${port} with ${rules.filter((r) => r.enabled).length} active rule(s)`);
log.info(`Webhook URL: https://<your-domain>/webhook${config.dryRun ? '   (DRY RUN: nothing will be sent)' : ''}`);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    log.info('Shutting down…');
    fs.unwatchFile(config.rulesFile);
    await app.stop();
    process.exit(0);
  });
}

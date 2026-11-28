// Wires hosted mode together. Used by cloud/index.js and the tests.
import { loadCloudConfig } from './config.js';
import { CloudStore, fileBackend, mongoBackend } from './store.js';
import { createEngine } from './engine.js';
import { createCloudServer } from './server.js';
import { createCipher } from './security.js';

const DAY = 24 * 60 * 60 * 1000;

export async function createCloudApp({ env = process.env, config: given, log, backend: injected, background }) {
  const config = given || loadCloudConfig(env);
  const backend = injected || (config.mongoUri ? await mongoBackend(config.mongoUri, config.mongoDb) : fileBackend(config.dataDir));
  const store = new CloudStore(backend, { log });
  await store.load();
  const cipher = createCipher(config.encryptionKey);
  const engine = createEngine({ config, store, cipher, log });
  const server = createCloudServer({ config, store, engine, cipher, log, background });

  const timers = [];
  return {
    config,
    store,
    engine,
    server,
    storageName: backend.name,
    async start() {
      await new Promise((resolve) => server.listen(config.port, resolve));
      engine.refreshTokens().catch((err) => log.error('Token refresh failed:', err));
      timers.push(
        setInterval(() => engine.refreshTokens().catch((err) => log.error('Token refresh failed:', err)), 6 * 60 * 60 * 1000),
        setInterval(() => store.prune(), DAY),
      );
      timers.forEach((t) => t.unref());
      return server.address().port;
    },
    async stop() {
      timers.forEach(clearInterval);
      await new Promise((resolve) => server.close(resolve));
      await store.flush();
      await backend.close?.();
    },
  };
}

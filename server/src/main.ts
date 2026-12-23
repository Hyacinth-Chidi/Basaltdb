import { ConfigError, loadConfig } from './config.js';
import { startWhenRecovered } from './start.js';
import { StartupError } from './startup/guards.js';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
  // A stop while the start waits for a disaster recovery to finish ends the wait (startWhenRecovered).
  const stopWaiting = new AbortController();
  const stopEarly = (): void => stopWaiting.abort();
  process.on('SIGTERM', stopEarly);
  process.on('SIGINT', stopEarly);
  const server = await startWhenRecovered(config, { signal: stopWaiting.signal });
  process.off('SIGTERM', stopEarly);
  process.off('SIGINT', stopEarly);
  if (!server) process.exit(0);
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    server.close().then(() => process.exit(0), (err) => {
      process.stderr.write(`Shutdown failed: ${(err as Error).message}\n`);
      process.exit(1);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  if (err instanceof StartupError) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
  process.stderr.write(`${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});

import { AdminRepo } from '../auth/admin-repo.js';
import { ConfigError, loadConfig } from '../config.js';
import { createPool } from '../db/meta.js';
import { RESET_ADMIN_MESSAGE, resetAdmin } from './reset-admin.js';
import { runRestoreFromStorage } from './restore-from-storage.js';

const USAGE = 'Usage: basalt <command>\n\nCommands:\n'
  + '  reset-admin            Remove the admin account so first-run setup can be repeated\n'
  + '  restore-from-storage   Rebuild a fresh install from the backups in cloud storage, after losing the VPS\n';

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'restore-from-storage') {
    return runRestoreFromStorage(args, {
      env: process.env, stdin: process.stdin,
      out: (text) => void process.stdout.write(text), err: (text) => void process.stderr.write(text),
    });
  }
  if (command !== 'reset-admin') {
    process.stderr.write(USAGE);
    return 2;
  }
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      return 1;
    }
    throw err;
  }
  const meta = createPool(
    config.pgEndpoints[config.pgPrimaryVersion]!, config.pgAdminUser, config.pgAdminPassword, config.metaDatabase, 1,
  );
  try {
    await resetAdmin(new AdminRepo(meta, config.secretKey), meta);
    process.stdout.write(`${RESET_ADMIN_MESSAGE}\n`);
    return 0;
  } finally {
    await meta.end();
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => { process.stderr.write(`${(err as Error).message}\n`); process.exitCode = 1; },
);

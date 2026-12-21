import { AdminRepo } from '../auth/admin-repo.js';
import { ConfigError, loadConfig } from '../config.js';
import { createPool } from '../db/meta.js';
import { RESET_ADMIN_MESSAGE, resetAdmin } from './reset-admin.js';

const USAGE = 'Usage: basalt <command>\n\nCommands:\n  reset-admin   Remove the admin account so first-run setup can be repeated\n';

async function main(): Promise<number> {
  const command = process.argv[2];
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

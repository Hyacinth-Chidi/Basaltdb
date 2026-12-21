import type pg from 'pg';
import type { AdminRepo } from '../auth/admin-repo.js';
import { audit } from '../audit/audit.js';

export const RESET_ADMIN_MESSAGE =
  "Admin account removed. Open the dashboard and complete first-run setup again (you'll need BASALT_SETUP_TOKEN). Projects are untouched.";

export async function resetAdmin(admins: AdminRepo, meta: pg.Pool): Promise<void> {
  await admins.deleteAll();
  await audit(meta, { action: 'admin.reset', detail: { via: 'cli' } });
}

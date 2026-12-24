import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ProjectDefaults, SettingsView } from '@basalt/shared';
import { audit } from '../audit/audit.js';
import type { RouteDeps } from './app.js';
import { requireAdmin } from './security.js';

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** A last label of digits only (`999.1.1.1`, `db.123`) is an IPv4-looking name, never a real hostname: it makes broken URLs. */
const NUMERIC_LAST_LABEL = /(?:^|\.)[0-9]+$/;

const publicHostBody = z.object({
  publicHost: z.string().nullable().transform((v) => (v === null ? null : v.trim().toLowerCase()))
    .refine((v) => v === null || isIP(v) === 4 || (isIP(v) === 0 && HOSTNAME.test(v) && !NUMERIC_LAST_LABEL.test(v)), 'Use a hostname or an IPv4 address. Basaltdb’s database ports are IPv4-only for now.'),
});

const defaultsBody = z.object({
  majorVersion: z.number().int(),
  connectionLimit: z.number().int().min(1).max(500),
  backupsEnabled: z.boolean(),
  internetAccess: z.boolean(),
  editorTimeoutSeconds: z.number().int().min(1).max(600),
}).strict();

/** The host shown in "elsewhere" connection strings: the setting, else the dashboard's own hostname. */
export async function resolvePublicHost(deps: RouteDeps): Promise<{ publicHost: string; isDefault: boolean }> {
  const stored = await deps.settings.getPublicHost();
  return stored === null
    ? { publicHost: new URL(deps.config.publicOrigin).hostname, isDefault: true }
    : { publicHost: stored, isDefault: false };
}

export function registerSettingsRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { settings, meta, servers } = deps;

  const view = async (): Promise<SettingsView> => {
    const host = await resolvePublicHost(deps);
    return { publicHost: host.publicHost, publicHostIsDefault: host.isDefault, defaults: await settings.getDefaults() };
  };

  app.get('/api/settings', { preHandler: requireAdmin }, view);

  app.put('/api/settings/public-host', { preHandler: requireAdmin }, async (req): Promise<SettingsView> => {
    const { publicHost } = publicHostBody.parse(req.body);
    await settings.setPublicHost(publicHost);
    await audit(meta, { action: 'settings.public_host', ip: req.ip, detail: { publicHost } });
    return view();
  });

  app.put('/api/settings/defaults', { preHandler: requireAdmin }, async (req): Promise<SettingsView> => {
    const next: ProjectDefaults = defaultsBody.parse(req.body);
    const enabled = (await servers.listManaged()).some((s) => s.majorVersion === next.majorVersion && s.status !== 'disabled');
    if (!enabled) throw new z.ZodError([{ code: 'custom', path: ['majorVersion'], message: `Postgres ${next.majorVersion} isn’t enabled` }]);
    const current = await settings.getDefaults();
    const fields = (Object.keys(next) as Array<keyof ProjectDefaults>).filter((k) => next[k] !== current[k]);
    await settings.setDefaults(next);
    await audit(meta, { action: 'settings.defaults', ip: req.ip, detail: { fields } });
    return view();
  });
}

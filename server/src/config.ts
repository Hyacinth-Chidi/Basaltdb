import { readFileSync } from 'node:fs';

export interface PgEndpoint { host: string; port: number }
export interface Config {
  httpPort: number; publicOrigin: string; cookieSecure: boolean; trustProxy: boolean;
  secretKey: Buffer; setupToken: string; pgAdminUser: string; pgAdminPassword: string;
  pgVersions: number[]; pgPrimaryVersion: number; pgEndpoints: Record<number, PgEndpoint>;
  pgPublishedPorts: Record<number, number>; hbaDir: string | null; netSubnet: string | null; netGateway: string | null;
  metaDatabase: string; staticDir: string | null; diskPath: string; procRoot: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

export function loadConfig(
  env: Env,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): Config {
  const optional = (name: string): string | undefined => {
    const v = env[name];
    return v === undefined || v === '' ? undefined : v;
  };
  const secret = (name: string): string | undefined => {
    const direct = optional(name);
    if (direct !== undefined) return direct;
    const file = optional(`${name}_FILE`);
    if (file === undefined) return undefined;
    try {
      return readFile(file).trim();
    } catch (e) {
      throw new ConfigError(`${name}_FILE: cannot read ${file} (${(e as Error).message})`);
    }
  };
  const required = (name: string, value: string | undefined): string => {
    if (value === undefined || value === '') throw new ConfigError(`${name} is required`);
    return value;
  };
  const bool = (name: string, def: boolean): boolean => {
    const v = optional(name);
    if (v === undefined) return def;
    if (v === 'true') return true;
    if (v === 'false') return false;
    throw new ConfigError(`${name} must be "true" or "false"`);
  };
  const port = (name: string, v: string, what: string): number => {
    if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 65535) {
      throw new ConfigError(`${name}: ${what} must be a port between 1 and 65535`);
    }
    return Number(v);
  };

  const httpPort = port('BASALT_HTTP_PORT', optional('BASALT_HTTP_PORT') ?? '8080', 'value');

  const publicOrigin = required('BASALT_PUBLIC_ORIGIN', optional('BASALT_PUBLIC_ORIGIN'));
  if (publicOrigin.endsWith('/')) throw new ConfigError('BASALT_PUBLIC_ORIGIN must not end with a slash');
  let origin: URL;
  try {
    origin = new URL(publicOrigin);
  } catch {
    throw new ConfigError('BASALT_PUBLIC_ORIGIN must be a valid URL such as https://db.example.com');
  }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') {
    throw new ConfigError('BASALT_PUBLIC_ORIGIN must start with http:// or https://');
  }

  const cookieSecure = bool('BASALT_COOKIE_SECURE', true);
  if (cookieSecure && origin.protocol !== 'https:') {
    throw new ConfigError(
      'BASALT_COOKIE_SECURE=true needs an https:// BASALT_PUBLIC_ORIGIN (set BASALT_COOKIE_SECURE=false only for local development)',
    );
  }
  const trustProxy = bool('BASALT_TRUST_PROXY', false);

  const keyB64 = required('BASALT_SECRET_KEY', secret('BASALT_SECRET_KEY'));
  const secretKey = Buffer.from(keyB64, 'base64');
  if (secretKey.length !== 32) {
    throw new ConfigError(`BASALT_SECRET_KEY must be base64 that decodes to exactly 32 bytes (got ${secretKey.length})`);
  }

  const setupToken = required('BASALT_SETUP_TOKEN', secret('BASALT_SETUP_TOKEN'));
  if (setupToken.length < 16) throw new ConfigError('BASALT_SETUP_TOKEN must be at least 16 characters');

  const pgAdminUser = optional('BASALT_PG_ADMIN_USER') ?? 'basalt_admin';
  const pgAdminPassword = required('BASALT_PG_ADMIN_PASSWORD', secret('BASALT_PG_ADMIN_PASSWORD'));

  const versionsRaw = required('BASALT_PG_VERSIONS', optional('BASALT_PG_VERSIONS'));
  const parsed = versionsRaw.split(',').map((s) => s.trim());
  if (parsed.some((s) => !/^\d+$/.test(s) || Number(s) < 13 || Number(s) > 99)) {
    throw new ConfigError('BASALT_PG_VERSIONS must be a comma-separated list of major versions between 13 and 99');
  }
  const pgVersions = [...new Set(parsed.map(Number))].sort((a, b) => a - b);

  const primaryRaw = required('BASALT_PG_PRIMARY_VERSION', optional('BASALT_PG_PRIMARY_VERSION'));
  const pgPrimaryVersion = /^\d+$/.test(primaryRaw) ? Number(primaryRaw) : NaN;
  if (!pgVersions.includes(pgPrimaryVersion)) {
    throw new ConfigError(`BASALT_PG_PRIMARY_VERSION (${primaryRaw}) must be one of BASALT_PG_VERSIONS (${pgVersions.join(',')})`);
  }

  const pgEndpoints: Record<number, PgEndpoint> = {};
  for (const m of pgVersions) {
    const name = `BASALT_PG_ENDPOINT_${m}`;
    const v = optional(name);
    if (v === undefined) {
      pgEndpoints[m] = { host: `basalt-pg${m}`, port: 5432 };
      continue;
    }
    const i = v.lastIndexOf(':');
    if (i <= 0) throw new ConfigError(`${name} must be host:port`);
    pgEndpoints[m] = { host: v.slice(0, i), port: port(name, v.slice(i + 1), 'port') };
  }

  const pgPublishedPorts: Record<number, number> = {};
  for (const m of pgVersions) {
    const name = `BASALT_PG_PORT_${m}`;
    const v = optional(name);
    pgPublishedPorts[m] = v === undefined ? 5400 + m : port(name, v, 'value');
  }

  const ipv4 = (v: string): boolean => {
    const parts = v.split('.');
    return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
  };
  const netSubnet = optional('BASALT_NET_SUBNET') ?? null;
  if (netSubnet !== null) {
    const [addr = '', bits = '', ...rest] = netSubnet.split('/');
    if (rest.length > 0 || !ipv4(addr) || !/^\d{1,2}$/.test(bits) || Number(bits) > 32) {
      throw new ConfigError('BASALT_NET_SUBNET must be an IPv4 CIDR such as 172.30.0.0/24');
    }
  }
  const netGateway = optional('BASALT_NET_GATEWAY') ?? null;
  if (netGateway !== null && !ipv4(netGateway)) {
    throw new ConfigError('BASALT_NET_GATEWAY must be an IPv4 address such as 172.30.0.1');
  }

  return {
    httpPort, publicOrigin, cookieSecure, trustProxy, secretKey, setupToken,
    pgAdminUser, pgAdminPassword, pgVersions, pgPrimaryVersion, pgEndpoints,
    pgPublishedPorts, hbaDir: optional('BASALT_HBA_DIR') ?? null, netSubnet, netGateway,
    metaDatabase: optional('BASALT_META_DB') ?? 'basalt',
    staticDir: optional('BASALT_STATIC_DIR') ?? null,
    diskPath: optional('BASALT_DISK_PATH') ?? '/',
    procRoot: optional('BASALT_PROC_ROOT') ?? '/proc',
  };
}

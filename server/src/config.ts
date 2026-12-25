import { readFileSync } from 'node:fs';

export interface PgEndpoint { host: string; port: number }
export interface Config {
  httpPort: number; publicOrigin: string; cookieSecure: boolean;
  /** Whose X-Forwarded-For is believed: nobody's, whoever connects (only for a network that has just the proxy), or these containers'. */
  trustProxy: boolean | string[];
  secretKey: Buffer; setupToken: string; pgAdminUser: string; pgAdminPassword: string;
  pgVersions: number[]; pgPrimaryVersion: number; pgEndpoints: Record<number, PgEndpoint>;
  pgPublishedPorts: Record<number, number>; hbaDir: string | null; netSubnet: string | null; netGateway: string | null;
  metaDatabase: string; staticDir: string | null; diskPath: string; procRoot: string;
  localBackupDir: string;
  /** Where the Postgres 16 client is (pg-tools.ts, usesOldClient). Null: the one on the PATH serves every version. */
  oldPgToolsDir: string | null;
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
  const proxies = optional('BASALT_TRUST_PROXY');
  let trustProxy: boolean | string[];
  if (proxies === undefined || proxies === 'true' || proxies === 'false') {
    trustProxy = proxies === 'true';
  } else {
    trustProxy = proxies.split(',').map((s) => s.trim());
    if (!trustProxy.every((h) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(h))) {
      throw new ConfigError('BASALT_TRUST_PROXY must be "true", "false" or the proxy’s container name (more than one: comma-separated)');
    }
  }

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

  // dokploy-network checks: the same rules as deploy/pg/entrypoint.sh, because pg_hba.conf's sameuser rule admits the
  // whole subnet. Octets with a leading zero are refused (they could be read as octal).
  const ipv4 = (v: string): number | null => {
    const parts = v.split('.');
    if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return null;
    return parts.reduce((n, p) => n * 256 + Number(p), 0);
  };
  const inCidr = (addr: number, net: number, bits: number): boolean =>
    Math.floor(addr / 2 ** (32 - bits)) === Math.floor(net / 2 ** (32 - bits));
  const privateBlocks: [number, number][] = [[ipv4('10.0.0.0')!, 8], [ipv4('172.16.0.0')!, 12], [ipv4('192.168.0.0')!, 16]];

  const netSubnet = optional('BASALT_NET_SUBNET') ?? null;
  let subnet: { net: number; bits: number } | null = null;
  if (netSubnet !== null) {
    const [addr = '', bitsRaw = '', ...rest] = netSubnet.split('/');
    const net = ipv4(addr);
    const bits = Number(bitsRaw);
    if (rest.length > 0 || net === null || !/^(0|[1-9]\d?)$/.test(bitsRaw) || bits > 32) {
      throw new ConfigError('BASALT_NET_SUBNET must be an IPv4 CIDR such as 172.30.0.0/24');
    }
    if (bits < 8 || bits > 30 || !privateBlocks.some(([block, blockBits]) => bits >= blockBits && inCidr(net, block, blockBits))) {
      throw new ConfigError(
        'BASALT_NET_SUBNET must be a private network (inside 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16) with a prefix from /8 to /30',
      );
    }
    subnet = { net, bits };
  }
  const netGateway = optional('BASALT_NET_GATEWAY') ?? null;
  if (netGateway !== null) {
    const gateway = ipv4(netGateway);
    if (gateway === null) throw new ConfigError('BASALT_NET_GATEWAY must be an IPv4 address such as 172.30.0.1');
    if (subnet !== null && !inCidr(gateway, subnet.net, subnet.bits)) {
      throw new ConfigError(`BASALT_NET_GATEWAY (${netGateway}) must be inside BASALT_NET_SUBNET (${netSubnet})`);
    }
  }

  return {
    httpPort, publicOrigin, cookieSecure, trustProxy, secretKey, setupToken,
    pgAdminUser, pgAdminPassword, pgVersions, pgPrimaryVersion, pgEndpoints,
    pgPublishedPorts, hbaDir: optional('BASALT_HBA_DIR') ?? null, netSubnet, netGateway,
    metaDatabase: optional('BASALT_META_DB') ?? 'basalt',
    staticDir: optional('BASALT_STATIC_DIR') ?? null,
    diskPath: optional('BASALT_DISK_PATH') ?? '/',
    procRoot: optional('BASALT_PROC_ROOT') ?? '/proc',
    localBackupDir: optional('BASALT_LOCAL_BACKUP_DIR') ?? '/var/lib/basalt/backups',
    oldPgToolsDir: optional('BASALT_OLD_PG_TOOLS_DIR') ?? null,
  };
}

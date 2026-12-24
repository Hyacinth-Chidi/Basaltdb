import type { ConnectionInfo } from '@basalt/shared';

export interface ConnectionSnippets {
  env: string;
  prisma: string;
  drizzle: string;
  node: string;
  psql: string;
}

const MASK = '••••••••';

function hostPart(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/**
 * Connection URL and copy-ready snippets. `password: null` masks it. `null` for "elsewhere" while
 * internet access is off.
 */
export function buildConnection(
  info: ConnectionInfo,
  mode: 'vps' | 'elsewhere',
  password: string | null,
): { url: string; snippets: ConnectionSnippets } | null {
  const target = mode === 'vps' ? info.vps : info.elsewhere;
  if (target === null) return null;
  const pw = password === null ? MASK : encodeURIComponent(password);
  const base = `postgresql://${encodeURIComponent(info.user)}:${pw}@${hostPart(target.host)}:${target.port}/${encodeURIComponent(info.database)}`;
  const url = mode === 'vps' ? base : `${base}?sslmode=require`;
  const nodeUrl = mode === 'vps' ? base : `${base}?sslmode=require&uselibpqcompat=true`;
  const head = `# .env\nDATABASE_URL="${nodeUrl}"\n\n`;
  return {
    url,
    snippets: {
      env: `DATABASE_URL="${url}"`,
      psql: `psql "${url}"`,
      node: `${head}import pg from 'pg';\n\nconst pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });`,
      drizzle: `${head}import { drizzle } from 'drizzle-orm/node-postgres';\n\nexport const db = drizzle(process.env.DATABASE_URL!);`,
      prisma: `${head}import { PrismaPg } from '@prisma/adapter-pg';\nimport { PrismaClient } from './generated/prisma/client';\n\nconst adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });\nexport const prisma = new PrismaClient({ adapter });`,
    },
  };
}

/** A password and the project it belongs to. */
export interface ProjectSecret {
  project: string;
  password: string;
}

/** The secret's password, only if it belongs to `project`: one project's password must never build another's URL. */
export function passwordFor(secret: ProjectSecret | null, project: string): string | null {
  return secret !== null && secret.project === project ? secret.password : null;
}

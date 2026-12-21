import type { ConnectionInfo } from '@basalt/shared';
import { describe, expect, it } from 'vitest';
import { buildConnection, passwordFor } from './connection';

const info: ConnectionInfo = {
  database: 'shop',
  user: 'shop',
  vps: { host: 'basalt-pg18', port: 5432 },
  elsewhere: { host: 'db.example.com', port: 5433 },
};

describe('buildConnection', () => {
  it('vps URL uses basalt-pg18:5432 and no sslmode', () => {
    const c = buildConnection(info, 'vps', 'pw')!;
    expect(c.url).toBe('postgresql://shop:pw@basalt-pg18:5432/shop');
    expect(c.snippets.env).toBe('DATABASE_URL="postgresql://shop:pw@basalt-pg18:5432/shop"');
    expect(c.snippets.node).not.toContain('sslmode');
  });

  it("elsewhere URL adds sslmode=require; node, drizzle and prisma add uselibpqcompat=true; psql and env don't", () => {
    const c = buildConnection(info, 'elsewhere', 'pw')!;
    const base = 'postgresql://shop:pw@db.example.com:5433/shop?sslmode=require';
    expect(c.url).toBe(base);
    expect(c.snippets.env).toBe(`DATABASE_URL="${base}"`);
    expect(c.snippets.psql).toBe(`psql "${base}"`);
    for (const k of ['node', 'drizzle', 'prisma'] as const) {
      expect(c.snippets[k]).toContain(`DATABASE_URL="${base}&uselibpqcompat=true"`);
    }
    expect(c.snippets.env).not.toContain('uselibpqcompat');
    expect(c.snippets.psql).not.toContain('uselibpqcompat');
  });

  it('masks the password until it is given', () => {
    expect(buildConnection(info, 'vps', null)!.url).toBe('postgresql://shop:••••••••@basalt-pg18:5432/shop');
  });

  it('percent-encodes the user and password but not the mask', () => {
    const c = buildConnection({ ...info, user: 'a b' }, 'vps', 'p@ss/w:rd')!;
    expect(c.url).toBe('postgresql://a%20b:p%40ss%2Fw%3Ard@basalt-pg18:5432/shop');
  });

  it('returns null for elsewhere while internet access is off', () => {
    expect(buildConnection({ ...info, elsewhere: null }, 'elsewhere', 'pw')).toBeNull();
  });

  it('brackets an IPv6 host', () => {
    const c = buildConnection({ ...info, elsewhere: { host: '2001:db8::1', port: 5432 } }, 'elsewhere', 'pw')!;
    expect(c.url).toBe('postgresql://shop:pw@[2001:db8::1]:5432/shop?sslmode=require');
  });

  it('snippets match the exact copy', () => {
    const c = buildConnection(info, 'vps', 'pw')!;
    const url = 'postgresql://shop:pw@basalt-pg18:5432/shop';
    const head = `# .env\nDATABASE_URL="${url}"\n\n`;
    expect(c.snippets.env).toBe(`DATABASE_URL="${url}"`);
    expect(c.snippets.psql).toBe(`psql "${url}"`);
    expect(c.snippets.node).toBe(
      `${head}import pg from 'pg';\n\nconst pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });`,
    );
    expect(c.snippets.drizzle).toBe(
      `${head}import { drizzle } from 'drizzle-orm/node-postgres';\n\nexport const db = drizzle(process.env.DATABASE_URL!);`,
    );
    expect(c.snippets.prisma).toBe(
      `${head}import { PrismaPg } from '@prisma/adapter-pg';\nimport { PrismaClient } from './generated/prisma/client';\n\nconst adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });\nexport const prisma = new PrismaClient({ adapter });`,
    );
  });
});

describe('passwordFor', () => {
  it('returns the password for its own project', () => {
    expect(passwordFor({ project: 'a', password: 'pw-a' }, 'a')).toBe('pw-a');
  });
  it('returns null for another project or no secret', () => {
    expect(passwordFor({ project: 'a', password: 'pw-a' }, 'b')).toBeNull();
    expect(passwordFor(null, 'a')).toBeNull();
  });
});

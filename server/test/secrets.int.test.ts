import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { generateProjectPassword, SCRAM_VERIFIER_RE, scramVerifier } from '../src/projects/secrets.js';
import { startPg } from './helpers/pg.js';

let db: Awaited<ReturnType<typeof startPg>>;
beforeAll(async () => { db = await startPg(18); }, 120_000);
afterAll(() => db.stop());

const connect = (user: string, password: string) =>
  new pg.Client({ host: db.endpoint.host, port: db.endpoint.port, user, password, database: 'postgres' });

it('produces a verifier Postgres accepts for login', async () => {
  const pw = generateProjectPassword();
  const verifier = scramVerifier(pw);
  expect(verifier).toMatch(SCRAM_VERIFIER_RE);
  const admin = connect(db.user, db.password);
  await admin.connect();
  try {
    await admin.query(`CREATE ROLE "t_scram" LOGIN PASSWORD '${verifier}'`);
    expect((await admin.query("select rolpassword from pg_authid where rolname = 't_scram'")).rows[0].rolpassword).toBe(verifier);
  } finally { await admin.end(); }

  const ok = connect('t_scram', pw);
  await ok.connect();
  expect((await ok.query('select 1 as n')).rows[0].n).toBe(1);
  await ok.end();

  const bad = connect('t_scram', pw + 'x');
  await expect(bad.connect()).rejects.toMatchObject({ code: '28P01' });
});

it('generates 32-char URL-safe unique passwords', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 1000; i++) {
    const p = generateProjectPassword();
    expect(p).toMatch(/^[A-Za-z0-9_-]{32}$/);
    seen.add(p);
  }
  expect(seen.size).toBe(1000);
});

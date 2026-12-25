import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { quoteIdent } from '../src/db/meta.js';
import { renderInternetRules } from '../src/hba/render.js';
import { generateProjectPassword, scramVerifier } from '../src/projects/secrets.js';
import { startManagedPg, type ManagedPg } from './helpers/managed-pg.js';

const HBA_REJECTS = /pg_hba\.conf rejects connection/;

// The pg_hba.conf written by deploy/pg/entrypoint.sh, exercised from both sides: the test process connects
// through the published port, so Postgres sees it arriving from the Docker gateway (it plays the dashboard
// for rule 1 and an outside client for every other rule), and runPsql connects from a container inside the
// same Docker network (it plays an app container on dokploy-network).
describe('Postgres access rules (deploy/pg/entrypoint.sh)', () => {
  let managed: ManagedPg;
  const passwords = { app_a: generateProjectPassword(), app_b: generateProjectPassword() };

  /** From the test process, i.e. from the gateway address. */
  const hostUrl = (role: string, password: string, db: string, query = ''): string =>
    `postgresql://${role}:${encodeURIComponent(password)}@${managed.endpoint.host}:${managed.endpoint.port}/${db}${query}`;
  /** From a container inside the Docker network. */
  const innerUrl = (role: string, password: string, db: string): string =>
    `postgresql://${role}:${encodeURIComponent(password)}@${managed.containerIp}:5432/${db}`;

  async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    managed = await startManagedPg(18);
    await withClient(hostUrl('basalt_admin', managed.adminPassword, 'postgres'), async (admin) => {
      for (const name of ['app_a', 'app_b'] as const) {
        await admin.query(`CREATE ROLE ${quoteIdent(name)} LOGIN PASSWORD '${scramVerifier(passwords[name])}'`);
        await admin.query(`CREATE DATABASE ${quoteIdent(name)} OWNER ${quoteIdent(name)}`);
        await admin.query(`REVOKE ALL ON DATABASE ${quoteIdent(name)} FROM PUBLIC`);
      }
    });
  });

  afterAll(async () => {
    await managed?.stop();
  });

  it('connects as basalt_admin from the dashboard address', async () => {
    const addr = await withClient(hostUrl('basalt_admin', managed.adminPassword, 'postgres'), async (c) =>
      (await c.query<{ addr: string }>('select host(inet_client_addr()) as addr')).rows[0]!.addr);
    // Every other test relies on this: connections from the test process arrive from the gateway.
    expect(addr).toBe(managed.gateway);
  });

  it('rejects basalt_admin from another container', async () => {
    // The image creates a database named after POSTGRES_USER, so without the basalt_admin reject rule the
    // sameuser rule would let any dokploy-network container that knows the password in as the superuser.
    for (const db of ['postgres', 'basalt_admin']) {
      const r = await managed.runPsql(innerUrl('basalt_admin', managed.adminPassword, db), 'select 1');
      expect(r.exitCode, db).not.toBe(0);
      expect(r.output, db).toMatch(HBA_REJECTS);
    }
  });

  it('rejects a project role from the gateway while internet access is off', async () => {
    expect(await managed.readInternetRules()).toBeNull();
    await expect(withClient(hostUrl('app_a', passwords.app_a, 'app_a'), async () => undefined)).rejects.toMatchObject({
      code: '28000',
      message: expect.stringMatching(HBA_REJECTS),
    });
  });

  it('lets a project role into its own database from inside dokploy-network', async () => {
    const r = await managed.runPsql(innerUrl('app_a', passwords.app_a, 'app_a'), 'select current_user');
    expect(r).toMatchObject({ exitCode: 0, output: expect.stringContaining('app_a') });
  });

  it('asks for the password on the rules that let someone in (scram-sha-256, never trust)', async () => {
    // The sameuser rule, from inside dokploy-network.
    const r = await managed.runPsql(innerUrl('app_a', 'not-the-password', 'app_a'), 'select 1');
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toMatch(/password authentication failed for user "app_a"/);
    // The basalt_admin rule, from the dashboard address.
    await expect(withClient(hostUrl('basalt_admin', 'not-the-password', 'postgres'), async () => undefined))
      .rejects.toMatchObject({ code: '28P01' });
  });

  it('keeps a project role out of other databases', async () => {
    for (const db of ['app_b', 'postgres']) {
      const r = await managed.runPsql(innerUrl('app_a', passwords.app_a, db), 'select 1');
      expect(r.exitCode, db).not.toBe(0);
      expect(r.output, db).toMatch(HBA_REJECTS);
    }
  });

  it('node-pg connects with uselibpqcompat=true once the project\'s internet rule exists', async () => {
    await managed.writeInternetRules(renderInternetRules([{ dbName: 'app_a', roleName: 'app_a' }]));
    expect(await managed.readInternetRules()).toContain('hostssl "app_a" "app_a" all scram-sha-256');
    await withClient(hostUrl('basalt_admin', managed.adminPassword, 'postgres'), (c) => c.query('select pg_reload_conf()'));

    const ssl = await withClient(hostUrl('app_a', passwords.app_a, 'app_a', '?sslmode=require&uselibpqcompat=true'), async (c) =>
      (await c.query<{ ssl: boolean }>('select ssl from pg_stat_ssl where pid = pg_backend_pid()')).rows[0]!.ssl);
    expect(ssl).toBe(true);
  });

  it('rejects the same connection without TLS even with internet access on', async () => {
    await expect(
      withClient(hostUrl('app_a', passwords.app_a, 'app_a', '?sslmode=disable'), async () => undefined),
    ).rejects.toMatchObject({ code: '28000', message: expect.stringMatching(HBA_REJECTS) });
  });

  it('node-pg without uselibpqcompat rejects the certificate', async () => {
    await expect(
      withClient(hostUrl('app_a', passwords.app_a, 'app_a', '?sslmode=require'), async () => undefined),
    ).rejects.toThrow(/self[- ]signed certificate/);
  });

  // The other values come from the bridge network (172.17.0.0/16 here) and are valid, so each row is refused
  // because of the one value it changes.
  const missing = (variable: string) => `basalt: ${variable} is missing or invalid; run deploy/init.sh again`;
  const notPrivate = (subnet: string) =>
    `basalt: BASALT_NET_SUBNET (${subnet}) is not a private range from /8 to /30 (inside 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16)`;
  it.each<{ name: string; env: Record<string, string>; message: string }>([
    { name: 'BASALT_NET_SUBNET is missing', env: { BASALT_NET_SUBNET: '' }, message: missing('BASALT_NET_SUBNET') },
    { name: 'BASALT_NET_SUBNET is invalid', env: { BASALT_NET_SUBNET: 'nope' }, message: missing('BASALT_NET_SUBNET') },
    { name: 'BASALT_NET_SUBNET is 0.0.0.0/0', env: { BASALT_NET_SUBNET: '0.0.0.0/0' }, message: notPrivate('0.0.0.0/0') },
    { name: 'BASALT_NET_SUBNET is a public range', env: { BASALT_NET_SUBNET: '8.8.0.0/16' }, message: notPrivate('8.8.0.0/16') },
    { name: 'BASALT_NET_SUBNET is narrower than /30', env: { BASALT_NET_SUBNET: '172.17.0.0/31' }, message: notPrivate('172.17.0.0/31') },
    { name: 'BASALT_NET_GATEWAY is outside BASALT_NET_SUBNET', env: { BASALT_NET_GATEWAY: '192.168.0.1' }, message: missing('BASALT_NET_GATEWAY') },
  ])('refuses to start when $name', async ({ env, message }) => {
    await expect(startManagedPg(18, { env })).rejects.toThrow(message);
  });
});

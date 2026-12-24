import pg from 'pg';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import type { Config, PgEndpoint } from '../config.js';
import { open, seal } from '../crypto/secretbox.js';
import { AppError } from '../errors.js';
import { PINNED_SEARCH_PATH, type AdminPools } from './admin-pools.js';
import type { AdminLogin } from './ref.js';

const CONNECT_TIMEOUT_MS = 5000;
/** 13 is the oldest that `DROP DATABASE … WITH (FORCE)` works on; the newest client tools here can't dump past 19. */
export const OLDEST_MAJOR = 13;
export const NEWEST_MAJOR = 19;

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ETIMEDOUT']);
const AUTH_SQLSTATES = new Set(['28P01', '28000']);

const name = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/, 'Name the server with 1–40 letters, digits, spaces, dots, hyphens or underscores.')
  .refine((n) => !/^basalt-/i.test(n), 'Names starting with basalt- are for Basaltdb’s own servers.');
const host = z.string().trim().regex(/^[A-Za-z0-9._:-]{1,253}$/, 'Enter the container’s name, or a host name or address.');
const port = z.number().int().min(1).max(65535);
const user = z.string().min(1, 'Enter the superuser’s name.').max(63);
const password = z.string().min(1, 'Enter the superuser’s password.').max(1000);

export const connectSchema = z.object({ name, host, port, user, password });
export const changeSchema = z.object({ name, host, port, user, password }).partial();
export type ConnectInput = z.infer<typeof connectSchema>;
export type ConnectPatch = z.infer<typeof changeSchema>;

/** What a server says about itself once logged in. */
export interface ServerFacts { majorVersion: number; versionString: string; systemIdentifier: string }

interface Row { id: number; name: string; host: string; port: number; admin_credentials_enc: Buffer | null; system_identifier: string | null }
interface Known { name: string; endpoint: PgEndpoint; systemIdentifier: string | null; user: string | null; password: string | null }

export interface ConnectedServersOptions {
  meta: pg.Pool; config: Config;
  /** Closed for a server whose login changed. */
  pools: () => Pick<AdminPools, 'drop' | 'get'>;
}

/**
 * The Postgres servers the owner already ran and connected to Basalt. Their superuser logins are sealed in the
 * `server` rows and opened only in memory; none reaches a message, the audit log or the browser.
 */
export class ConnectedServers {
  private readonly known = new Map<number, Known>();

  constructor(private readonly o: ConnectedServersOptions) {}

  /** At startup. A row whose login doesn't open (another BASALT_SECRET_KEY, a recovery) needs it entered again. */
  async load(): Promise<void> {
    const { rows } = await this.o.meta.query<Row>(
      "select id, name, host, port, admin_credentials_enc, system_identifier from server where kind = 'connected' order by id",
    );
    this.known.clear();
    for (const r of rows) {
      let login: { user: string; password: string } | null = null;
      try {
        if (r.admin_credentials_enc) login = JSON.parse(open(this.o.config.secretKey, r.admin_credentials_enc)) as { user: string; password: string };
      } catch { /* entered again through change() */ }
      this.known.set(r.id, {
        name: r.name, endpoint: { host: r.host, port: r.port }, systemIdentifier: r.system_identifier,
        user: login?.user ?? null, password: login?.password ?? null,
      });
    }
  }

  login(id: number): AdminLogin {
    const s = this.known.get(id);
    if (!s) throw new AppError(404, 'not_found', 'That server isn’t connected any more.');
    if (s.user === null || s.password === null) {
      throw new AppError(409, 'server_login', `The login of “${s.name}” has to be entered again: Server health → Edit connection.`);
    }
    return { endpoint: s.endpoint, user: s.user, password: s.password };
  }

  /** The server's name and address, or a 404. */
  get(id: number): { id: number; name: string; endpoint: PgEndpoint } {
    const s = this.known.get(id);
    if (!s) throw new AppError(404, 'not_found', 'No such server.');
    return { id, name: s.name, endpoint: s.endpoint };
  }

  /** Logs in and checks that Basalt can use the server; stores nothing. */
  async test(i: Omit<ConnectInput, 'name'>): Promise<ServerFacts> {
    const facts = await readFacts({ endpoint: { host: i.host, port: i.port }, user: i.user, password: i.password });
    await this.refuseOwn(facts);
    return facts;
  }

  async connect(raw: ConnectInput, ctx: { ip: string }): Promise<number> {
    const i = connectSchema.parse(raw);
    const facts = await this.test(i);
    this.refuseTwice(facts, null);
    let id: number;
    try {
      const { rows } = await this.o.meta.query<{ id: number }>(
        `insert into server (name, kind, major_version, host, port, admin_credentials_enc, system_identifier, status, last_checked_at)
         values ($1, 'connected', $2, $3, $4, $5, $6, 'online', now()) returning id`,
        [i.name, facts.majorVersion, i.host, i.port, this.sealed(i), facts.systemIdentifier],
      );
      id = rows[0]!.id;
    } catch (e) {
      throw taken(e, i.name);
    }
    this.known.set(id, {
      name: i.name, endpoint: { host: i.host, port: i.port }, systemIdentifier: facts.systemIdentifier, user: i.user, password: i.password,
    });
    await audit(this.o.meta, { action: 'server.connected', target: i.name, ip: ctx.ip, detail: { host: i.host, port: i.port, majorVersion: facts.majorVersion } });
    return id;
  }

  /** Any of the name, address and login; the new ones are tried before they are saved. */
  async change(id: number, raw: ConnectPatch, ctx: { ip: string }): Promise<void> {
    const patch = changeSchema.parse(raw);
    const now = this.known.get(id);
    if (!now) throw new AppError(404, 'not_found', 'No such server.');
    const next = {
      name: patch.name ?? now.name, host: patch.host ?? now.endpoint.host, port: patch.port ?? now.endpoint.port,
      user: patch.user ?? now.user, password: patch.password ?? now.password,
    };
    if (next.user === null || next.password === null) throw new AppError(400, 'invalid_input', 'Enter the superuser’s name and password.');
    const login = { ...next, user: next.user, password: next.password };
    const facts = await this.test(login);
    this.refuseTwice(facts, id);
    try {
      await this.o.meta.query(
        `update server set name = $2, host = $3, port = $4, admin_credentials_enc = $5, system_identifier = $6, major_version = $7,
                           status = 'online', status_detail = null, last_checked_at = now()
         where id = $1`,
        [id, login.name, login.host, login.port, this.sealed(login), facts.systemIdentifier, facts.majorVersion],
      );
    } catch (e) {
      throw taken(e, login.name);
    }
    this.known.set(id, {
      name: login.name, endpoint: { host: login.host, port: login.port }, systemIdentifier: facts.systemIdentifier,
      user: login.user, password: login.password,
    });
    await this.o.pools().drop({ connectedId: id });
    await audit(this.o.meta, { action: 'server.changed', target: login.name, ip: ctx.ip, detail: { host: login.host, port: login.port } });
  }

  /** Forgets the server; nothing on it changes. Refused while it has projects. */
  async disconnect(id: number, ctx: { ip: string }): Promise<void> {
    const { name: label } = this.get(id);
    const { rowCount } = await this.o.meta.query(
      "delete from server where id = $1 and kind = 'connected' and not exists (select 1 from project where server_id = $1)", [id],
    );
    if (rowCount === 0) {
      throw new AppError(409, 'has_projects', `“${label}” still has projects. Remove them from Basaltdb first; their databases stay as they are.`);
    }
    this.known.delete(id);
    await this.o.pools().drop({ connectedId: id });
    await audit(this.o.meta, { action: 'server.disconnected', target: label, ip: ctx.ip });
  }

  private sealed(i: { user: string; password: string }): Buffer {
    return seal(this.o.config.secretKey, JSON.stringify({ user: i.user, password: i.password }));
  }

  private refuseTwice(facts: ServerFacts, self: number | null): void {
    for (const [id, s] of this.known) {
      if (id !== self && s.systemIdentifier === facts.systemIdentifier) {
        throw new AppError(409, 'already_connected', `This server is already connected, as “${s.name}”.`);
      }
    }
  }

  /** One of Basalt's own servers isn't an existing one. A server of Basalt's that is down can't be compared. */
  private async refuseOwn(facts: ServerFacts): Promise<void> {
    await Promise.all(this.o.config.pgVersions.map(async (major) => {
      const same = await this.o.pools().get(major)
        .query<{ same: boolean }>('select system_identifier::text = $1 as same from pg_control_system()', [facts.systemIdentifier])
        .then((r) => r.rows[0]?.same === true, () => false);
      if (same) throw new AppError(409, 'own_server', `This is Basaltdb’s own Postgres ${major}. Its databases are already here.`);
    }));
  }
}

function taken(e: unknown, label: string): unknown {
  const err = e as { code?: string; constraint?: string };
  if (err.code !== '23505') return e;
  if (err.constraint === 'server_connected_identifier') return new AppError(409, 'already_connected', 'This server is already connected.');
  return new AppError(409, 'name_taken', `A server named “${label}” already exists.`);
}

/** Logs in to `postgres` and reads what connecting needs; every refusal is an AppError the owner can act on. */
async function readFacts(l: AdminLogin): Promise<ServerFacts> {
  const where = `${l.endpoint.host}:${l.endpoint.port}`;
  const client = new pg.Client({
    host: l.endpoint.host, port: l.endpoint.port, user: l.user, password: l.password, database: 'postgres',
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS, query_timeout: CONNECT_TIMEOUT_MS, options: PINNED_SEARCH_PATH,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    const { rows: [me] } = await client.query<{ super: boolean; num: number; version: string }>(
      `select r.rolsuper as super, current_setting('server_version_num')::int as num, current_setting('server_version') as version
       from pg_roles r where r.rolname = current_user`,
    );
    const majorVersion = Math.floor(me!.num / 10000);
    if (majorVersion < OLDEST_MAJOR || majorVersion > NEWEST_MAJOR) {
      throw new AppError(400, 'version_unsupported', `${where} runs Postgres ${majorVersion}. Basaltdb can use ${OLDEST_MAJOR} to ${NEWEST_MAJOR}.`);
    }
    if (!me!.super) {
      throw new AppError(400, 'not_superuser', `${l.user} isn’t a superuser there. Use the user the container was created with (POSTGRES_USER, or postgres).`);
    }
    const { rows: [id] } = await client.query<{ id: string }>('select system_identifier::text as id from pg_control_system()');
    return { majorVersion, versionString: me!.version, systemIdentifier: id!.id };
  } catch (e) {
    if (e instanceof AppError) throw e;
    const err = e as { code?: unknown; message?: unknown; errors?: Array<{ code?: unknown }> };
    const codes = [err.code, ...(err.errors ?? []).map((x) => x.code)].filter((c): c is string => typeof c === 'string');
    const message = typeof err.message === 'string' ? err.message : String(e);
    if (codes.some((c) => NETWORK_CODES.has(c)) || /timeout/i.test(message)) {
      throw new AppError(400, 'unreachable', `Can’t reach ${where}. Check that the container is running and has joined Basaltdb’s network (the install guide shows how).`);
    }
    if (codes.some((c) => AUTH_SQLSTATES.has(c))) throw new AppError(400, 'login_refused', `${where} answered, but refused that user name or password.`);
    if (codes.includes('3D000')) throw new AppError(400, 'no_postgres_db', `${where} has no database named postgres, which Basaltdb connects to.`);
    throw new AppError(400, 'connect_failed', `Couldn’t use ${where}: ${message.slice(0, 200)}`);
  } finally {
    await client.end().catch(() => {});
  }
}

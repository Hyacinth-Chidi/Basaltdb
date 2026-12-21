import type pg from 'pg';
import { randomToken, sha256Hex } from '../crypto/tokens.js';

export const SESSION_IDLE_MS = 12 * 3600_000;
export const SESSION_ABSOLUTE_MS = 7 * 24 * 3600_000;
const TOUCH_INTERVAL_MS = 60_000;

export interface Session {
  idHash: string;
  kind: 'setup' | 'admin';
  csrfToken: string;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
}

interface SessionRow {
  id_hash: string;
  kind: Session['kind'];
  csrf_token: string;
  created_at: Date;
  last_seen_at: Date;
  expires_at: Date;
}

function toSession(r: SessionRow): Session {
  return {
    idHash: r.id_hash,
    kind: r.kind,
    csrfToken: r.csrf_token,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    expiresAt: r.expires_at,
  };
}

/** Server-side sessions. Only the SHA-256 of the token is stored; all times come from `now`. */
export class SessionStore {
  constructor(private readonly pool: pg.Pool, private readonly now: () => Date = () => new Date()) {}

  async create(kind: Session['kind'], meta: { ip: string; userAgent: string }): Promise<{ token: string; session: Session }> {
    return this.insert(this.pool, kind, meta);
  }

  /** Deletes every session and inserts a new one on `client`, so the caller can make it atomic with other writes. */
  async replaceAllWithin(
    client: pg.PoolClient, kind: Session['kind'], meta: { ip: string; userAgent: string },
  ): Promise<{ token: string; session: Session }> {
    await client.query('delete from session');
    return this.insert(client, kind, meta);
  }

  private async insert(
    db: pg.Pool | pg.PoolClient, kind: Session['kind'], meta: { ip: string; userAgent: string },
  ): Promise<{ token: string; session: Session }> {
    const token = randomToken();
    const at = this.now();
    const session: Session = {
      idHash: sha256Hex(token),
      kind,
      csrfToken: randomToken(),
      createdAt: at,
      lastSeenAt: at,
      expiresAt: new Date(at.getTime() + SESSION_ABSOLUTE_MS),
    };
    await db.query(
      `insert into session (id_hash, kind, csrf_token, created_at, last_seen_at, expires_at, ip, user_agent)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [session.idHash, kind, session.csrfToken, at, at, session.expiresAt, meta.ip, meta.userAgent],
    );
    return { token, session };
  }

  /** `touch: false` (background polling) checks expiry but doesn't move last_seen_at, so polling can't keep a session alive. */
  async get(token: string, opts: { touch?: boolean } = {}): Promise<Session | null> {
    const idHash = sha256Hex(token);
    const r = await this.pool.query<SessionRow>('select * from session where id_hash = $1', [idHash]);
    if (r.rowCount === 0) return null;
    const session = toSession(r.rows[0]);
    const at = this.now();
    if (at.getTime() - session.lastSeenAt.getTime() > SESSION_IDLE_MS || at.getTime() >= session.expiresAt.getTime()) {
      await this.pool.query('delete from session where id_hash = $1', [idHash]);
      return null;
    }
    if (opts.touch !== false && at.getTime() - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
      await this.pool.query('update session set last_seen_at = $2 where id_hash = $1', [idHash, at]);
      session.lastSeenAt = at;
    }
    return session;
  }

  async promote(token: string): Promise<void> {
    const at = this.now();
    await this.pool.query(
      `update session set kind = 'admin', created_at = $2, last_seen_at = $2, expires_at = $3
       where id_hash = $1 and kind = 'setup'`,
      [sha256Hex(token), at, new Date(at.getTime() + SESSION_ABSOLUTE_MS)],
    );
  }

  async revoke(token: string): Promise<void> {
    await this.pool.query('delete from session where id_hash = $1', [sha256Hex(token)]);
  }

  async revokeAllExcept(token: string): Promise<number> {
    const r = await this.pool.query('delete from session where id_hash <> $1', [sha256Hex(token)]);
    return r.rowCount ?? 0;
  }

}

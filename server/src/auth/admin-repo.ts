import { createHmac, hkdfSync } from 'node:crypto';
import type pg from 'pg';
import type { SetupState } from '@basalt/shared';
import { open, seal } from '../crypto/secretbox.js';
import { sha256Hex } from '../crypto/tokens.js';
import { normalizeRecoveryCode } from './recovery-codes.js';

export interface AdminRow {
  /** What the admin signs in with. An install from before emails keeps its username here. */
  email: string;
  passwordHash: string;
  /** Whether login asks for a code. */
  totpEnabled: boolean;
  /** Always there, even with 2FA off (then no authenticator is known to have it): the key check at startup may need it. */
  totpSecret: string;
  totpLastStep: number | null;
  setupCompletedAt: Date | null;
}

export class SetupAlreadyDoneError extends Error {
  constructor() {
    super('setup is already complete');
    this.name = 'SetupAlreadyDoneError';
  }
}

export class AdminRepo {
  private readonly recoveryKey: Buffer;

  constructor(private readonly pool: pg.Pool, private readonly key: Buffer) {
    this.recoveryKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'basalt recovery codes', 32));
  }

  private hmacCode(code: string): string {
    return createHmac('sha256', this.recoveryKey).update(normalizeRecoveryCode(code)).digest('hex');
  }

  async get(): Promise<AdminRow | null> {
    const r = await this.pool.query(
      'select email, password_hash, totp_enabled, totp_secret_enc, totp_last_step, setup_completed_at from admin_user where id = 1',
    );
    if (r.rowCount === 0) return null;
    const row = r.rows[0];
    return {
      email: row.email,
      passwordHash: row.password_hash,
      totpEnabled: row.totp_enabled,
      totpSecret: open(this.key, row.totp_secret_enc),
      totpLastStep: row.totp_last_step === null ? null : Number(row.totp_last_step),
      setupCompletedAt: row.setup_completed_at,
    };
  }

  async setupState(): Promise<SetupState> {
    const r = await this.pool.query('select setup_completed_at from admin_user where id = 1');
    if (r.rowCount === 0) return 'needed';
    return r.rows[0].setup_completed_at === null ? 'in-progress' : 'done';
  }

  /** `inTx` runs inside the same transaction, after the upsert holds the admin_user row lock (serialises concurrent starts). */
  async startSetup(
    email: string, passwordHash: string, totpSecret: string,
    inTx?: (client: pg.PoolClient) => Promise<void>,
  ): Promise<void> {
    const enc = seal(this.key, totpSecret);
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      // The WHERE makes the upsert a no-op (zero rows) once setup is complete, atomically.
      const r = await client.query(
        `insert into admin_user (id, email, password_hash, totp_secret_enc)
         values (1, $1, $2, $3)
         on conflict (id) do update
           set email = excluded.email, password_hash = excluded.password_hash,
               totp_secret_enc = excluded.totp_secret_enc, totp_last_step = null, totp_enabled = false
           where admin_user.setup_completed_at is null
         returning id`,
        [email, passwordHash, enc],
      );
      if (r.rowCount === 0) throw new SetupAlreadyDoneError();
      await client.query('delete from recovery_code');
      if (inTx) await inTx(client);
      await client.query('commit');
    } catch (e) {
      await client.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async setRecoveryCodes(codes: string[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query('delete from recovery_code');
      if (codes.length > 0) {
        await client.query(
          'insert into recovery_code (code_hash, hmac) select unnest($1::text[]), true',
          [codes.map((c) => this.hmacCode(c))],
        );
      }
      await client.query('commit');
    } catch (e) {
      await client.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  /** Setup's authenticator was verified with the code of `step`: from now on login asks for one. Not if setup started over since. */
  async enableTotp(step: number): Promise<void> {
    await this.pool.query('update admin_user set totp_enabled = true where id = 1 and totp_last_step = $1', [step]);
  }

  /** Login stops asking for a code. A pairing under way is dropped, and so are the recovery codes, which stood in for the code. */
  async disableTotp(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `update admin_user set totp_enabled = false,
           totp_pending_enc = null, totp_pending_at = null, totp_pending_session = null where id = 1`,
      );
      await client.query('delete from recovery_code');
      await client.query('commit');
    } catch (e) {
      await client.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async completeSetup(): Promise<void> {
    await this.pool.query('update admin_user set setup_completed_at = now() where id = 1 and setup_completed_at is null');
  }

  async setPassword(hash: string): Promise<void> {
    await this.pool.query('update admin_user set password_hash = $1 where id = 1', [hash]);
  }

  /** Stores the pending secret with the session that started it and the (app-clock) start time. */
  async setPendingTotp(secret: string, sessionIdHash: string, at: Date): Promise<void> {
    await this.pool.query(
      'update admin_user set totp_pending_enc = $1, totp_pending_session = $2, totp_pending_at = $3 where id = 1',
      [seal(this.key, secret), sessionIdHash, at],
    );
  }

  /** `sealed` is the stored ciphertext, passed back to confirmPendingTotp so it promotes exactly the secret that was verified. */
  async getPendingTotp(): Promise<{ secret: string; sealed: Buffer; sessionIdHash: string; at: Date } | null> {
    const r = await this.pool.query(
      'select totp_pending_enc, totp_pending_session, totp_pending_at from admin_user where id = 1',
    );
    const row = r.rows[0];
    if (!row || row.totp_pending_enc === null || row.totp_pending_at === null || row.totp_pending_session === null) return null;
    return {
      secret: open(this.key, row.totp_pending_enc), sealed: row.totp_pending_enc,
      sessionIdHash: row.totp_pending_session, at: row.totp_pending_at,
    };
  }

  /**
   * One statement, conditional on exactly what was verified (same ciphertext, same starting session, still inside the
   * window), so a racing start or a second confirm updates 0 rows. Two-factor authentication is on from here.
   */
  async confirmPendingTotp(p: { step: number; sealedSecret: Buffer; sessionIdHash: string; cutoff: Date }): Promise<boolean> {
    const r = await this.pool.query(
      `update admin_user
         set totp_secret_enc = totp_pending_enc, totp_last_step = $1, totp_enabled = true,
             totp_pending_enc = null, totp_pending_at = null, totp_pending_session = null
       where id = 1 and totp_pending_enc = $2 and totp_pending_session = $3 and totp_pending_at > $4
       returning id`,
      [p.step, p.sealedSecret, p.sessionIdHash, p.cutoff],
    );
    return r.rowCount === 1;
  }

  async setTotpLastStep(step: number): Promise<void> {
    await this.pool.query('update admin_user set totp_last_step = $1 where id = 1', [step]);
  }

  /** Atomically records `step` as used; false if it (or a later step) was already claimed. */
  async claimTotpStep(step: number): Promise<boolean> {
    const r = await this.pool.query(
      'update admin_user set totp_last_step = $1 where id = 1 and (totp_last_step is null or totp_last_step < $1) returning id',
      [step],
    );
    return r.rowCount === 1;
  }

  /** Matches HMAC rows by HMAC and legacy (pre-M2) rows by plain SHA-256. */
  async consumeRecoveryCode(code: string): Promise<boolean> {
    const r = await this.pool.query(
      `update recovery_code set used_at = now()
       where used_at is null and ((hmac and code_hash = $1) or (not hmac and code_hash = $2))
       returning id`,
      [this.hmacCode(code), sha256Hex(normalizeRecoveryCode(code))],
    );
    return r.rowCount === 1;
  }

  async deleteAll(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query('delete from admin_user');
      await client.query('delete from recovery_code');
      await client.query('delete from session');
      await client.query('commit');
    } catch (e) {
      await client.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
}

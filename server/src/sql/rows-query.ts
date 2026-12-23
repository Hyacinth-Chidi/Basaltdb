import type { Socket } from 'node:net';
import pg from 'pg';

/** The parts of pg's connection a query drives; pg's own types leave them out. */
interface Wire {
  stream: Socket;
  parse(m: { text: string }): void;
  bind(m: { portal: string; statement: string; values: ReadonlyArray<string | null> }): void;
  describe(m: { type: 'P'; name: string }): void;
  execute(m: { portal: string; rows: number }): void;
  close(m: { type: 'P'; name: string }): void;
  flush(): void;
  sync(): void;
  sendCopyFail(message: string): void;
  on(event: string, fn: (m: never) => void): void;
  once(event: string, fn: () => void): void;
}
export const wireOf = (client: pg.Client): Wire => (client as unknown as { connection: Wire }).connection;

export type RawRow = Array<string | null>;
export interface RowsField { name: string; dataTypeID: number }
export interface RowsOutcome {
  fields: RowsField[]; command: string | null; rowCount: number | null;
  /** `next` said stop while Postgres had more rows. */
  stopped: boolean;
}
export interface RowsHandlers {
  /** Called for each row as it arrives, so nothing piles up here. Must not throw. */
  onRow(row: RawRow): void;
  /** How many rows to ask for: at the start, and each time that many have come. 0 stops the query there. */
  next(): number;
  onFields?(fields: RowsField[]): void;
}

/** No message from Postgres (a row, an error) may be larger: pg holds a message whole before anyone can look at it. */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
export class ResultTooLargeError extends Error {
  constructor() {
    super('This result is too large to show: more than 64 MB came at once.');
  }
}

/**
 * One command over the extended protocol, so text Postgres reads as several commands is refused (pg would use the
 * simple protocol, which runs them all). pg-cursor isn't used because it throws inside the socket handler on COPY,
 * which ends the process, drops an error that comes after the command finished (a deferred constraint at commit),
 * and waits forever to close once the session is gone.
 *
 * Settles when the session is ready for its next command, or gone; the transaction status is up to date by then.
 */
class RowsQuery implements pg.Submittable {
  /** pg fills this in for a query without one; it is never called. */
  callback = () => {};
  readonly done: Promise<RowsOutcome>;
  private resolve!: (o: RowsOutcome) => void;
  private reject!: (e: unknown) => void;
  private fields: RowsField[] = [];
  private command: string | null = null;
  private rowCount: number | null = null;
  private stopped = false;
  private synced = false;
  private failed = false;

  constructor(private readonly text: string, private readonly values: ReadonlyArray<string | null>, private readonly on: RowsHandlers) {
    this.done = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
  }

  submit(connection: unknown): void {
    const c = connection as Wire;
    c.stream.cork();
    try {
      c.parse({ text: this.text });
      c.bind({ portal: '', statement: '', values: this.values });
      c.describe({ type: 'P', name: '' });
      this.ask(c);
    } finally {
      c.stream.uncork();
    }
  }

  private ask(c: Wire): void {
    const rows = this.on.next();
    if (rows > 0) {
      c.execute({ portal: '', rows });
      c.flush();
      return;
    }
    // Closed, not just left: an open portal would keep its table in use for the rest of the transaction.
    this.stopped = true;
    c.close({ type: 'P', name: '' });
    this.sync(c);
  }

  private sync(c: Wire): void {
    if (this.synced) return;
    this.synced = true;
    c.sync();
  }

  handleRowDescription(m: { fields: RowsField[] }): void {
    this.fields = m.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID }));
    this.on.onFields?.(this.fields);
  }

  handleDataRow(m: { fields: RawRow }): void {
    this.on.onRow(m.fields);
  }

  handlePortalSuspended(c: Wire): void {
    this.ask(c);
  }

  handleCommandComplete(m: { text: string }, c: Wire): void {
    // "SELECT 5", "INSERT 0 1", "CREATE TABLE": the first word, and the last number when there is one.
    const tag = /^([A-Za-z]+)(?: (\d+))?(?: (\d+))?/.exec(m.text);
    this.command = tag?.[1] ?? null;
    const n = tag?.[3] ?? tag?.[2];
    this.rowCount = n === undefined ? null : Number(n);
    this.sync(c);
  }

  handleEmptyQuery(c: Wire): void {
    this.sync(c);
  }

  handleCopyInResponse(c: Wire): void {
    c.sendCopyFail('COPY FROM STDIN has no data to read here');
  }

  /** COPY TO STDOUT: its data has nowhere to go. */
  handleCopyData(): void {}

  handleReadyForQuery(): void {
    this.resolve({ fields: this.fields, command: this.command, rowCount: this.rowCount, stopped: this.stopped });
  }

  handleError(e: unknown, c: Wire): void {
    if (this.failed) return;
    this.failed = true;
    // Anything but an error Postgres reported means the session itself is unusable.
    if (!(e instanceof pg.DatabaseError) || c.stream.destroyed) {
      this.reject(e);
      return;
    }
    const settle = () => this.reject(e);
    c.once('readyForQuery', settle);
    c.once('end', settle);
    this.sync(c);
  }
}

/**
 * Runs `text` on the session, handing over each row. Rows and parameters are Postgres's own text: no number, date or
 * JSON parsing, so nothing loses digits or shape. Rejects with Postgres's error.
 */
export function queryRows(client: pg.Client, text: string, values: ReadonlyArray<string | null>, on: RowsHandlers): Promise<RowsOutcome> {
  const q = new RowsQuery(text, values, on);
  client.query(q);
  return q.done;
}

/** Ends the session when one message grows past MAX_MESSAGE_BYTES, before it can fill the dashboard's memory. */
export function limitMessages(client: pg.Client): void {
  const c = wireOf(client);
  let bytes = 0;
  // pg reads each chunk first and emits a message for every one completed in it.
  c.on('message', () => { bytes = 0; });
  c.stream.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > MAX_MESSAGE_BYTES) c.stream.destroy(new ResultTooLargeError());
  });
}

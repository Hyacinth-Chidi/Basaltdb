import { parse } from 'libpg-query';
import type { GuardKind } from '@basalt/shared';

/** The Postgres grammar libpg-query 18.x parses. Text for a newer server may not parse (guard: 'unreadable'). */
export const PARSER_MAJOR = 18;

export interface GuardFinding {
  kind: Exclude<GuardKind, 'unreadable'>;
  target: string | null;
  objectType: string | null;
  /** For estimates: the table a DELETE/UPDATE/TRUNCATE/DROP TABLE/DROP COLUMN acts on. */
  relation: { schema: string | null; name: string } | null;
}

export interface AnalyzedStatement {
  index: number;
  /**
   * Exact slice of the input, `input.slice(offset, offset + length)`, in UTF-16 units. It starts at the statement's
   * first token (Postgres 18's parser skips leading whitespace and comments) and leaves out the `;`.
   */
  text: string; offset: number; length: number;
  /** The parse node's name: 'SelectStmt', 'DeleteStmt', 'TransactionStmt', … */
  type: string;
  /** TransactionStmt.kind, e.g. 'TRANS_STMT_BEGIN'; null for every other statement. */
  transactionKind: string | null;
  /** A SelectStmt with no INTO, no FOR UPDATE/SHARE and no INSERT/UPDATE/DELETE/MERGE anywhere inside. */
  plainRead: boolean;
  /** COPY … TO STDOUT or FROM STDIN: its data would go through the client. */
  clientCopy: boolean;
  /** Calls a function somewhere, so running it can do more than read. */
  callsFunction: boolean;
  guard: GuardFinding[];
}

export type Analysis =
  | { ok: true; statements: AnalyzedStatement[] }
  /** `gaveUp`: not a syntax error, the parser ran into a limit of its own, so the text may be fine for Postgres. */
  | { ok: false; message: string; position: number | null; gaveUp: boolean };

type Node = Record<string, unknown>;
interface RawStmt { stmt: Node; stmt_location?: number; stmt_len?: number }
interface ParseError { message?: string; sqlDetails?: { cursorPosition?: number } }

export function byteToCharOffset(text: string, byteOffset: number): number {
  return Buffer.from(text, 'utf8').subarray(0, byteOffset).toString('utf8').length;
}

/** Postgres (and libpg-query's `cursorPosition`) count characters (code points); JavaScript counts UTF-16 units. */
export function codePointToCharOffset(text: string, codePoints: number): number {
  let units = 0;
  let n = 0;
  for (const ch of text) {
    if (n === codePoints) break;
    units += ch.length;
    n++;
  }
  return units;
}

export async function analyzeSql(sql: string): Promise<Analysis> {
  if (sql.trim() === '') return { ok: true, statements: [] };   // the wrapper refuses empty input outright
  let stmts: RawStmt[];
  try {
    const tree = (await parse(sql)) as { stmts?: RawStmt[] };
    stmts = tree.stmts ?? [];
  } catch (e) {
    const err = e as ParseError;
    const at = err.sqlDetails?.cursorPosition;   // 0-based, in characters
    return {
      ok: false,
      message: err.message ?? String(e),
      position: typeof at === 'number' && at >= 0 ? codePointToCharOffset(sql, at) : null,
      gaveUp: err.sqlDetails === undefined || /^(memory exhausted|stack depth|out of memory)/.test(err.message ?? ''),
    };
  }
  const buf = Buffer.from(sql, 'utf8');
  const statements = stmts.map((raw, index): AnalyzedStatement => {
    const startByte = raw.stmt_location ?? 0;
    const endByte = raw.stmt_len === undefined || raw.stmt_len === 0 ? buf.length : startByte + raw.stmt_len;
    const offset = buf.subarray(0, startByte).toString('utf8').length;
    const text = buf.subarray(startByte, endByte).toString('utf8');
    const [type, body] = only(raw.stmt);
    return {
      index, text, offset, length: text.length, type,
      transactionKind: type === 'TransactionStmt' ? String((body as Node).kind ?? '') || null : null,
      plainRead: type === 'SelectStmt' && !writesOrLocks(raw.stmt),
      clientCopy: type === 'CopyStmt' && (body as Node).filename === undefined,
      callsFunction: contains(raw.stmt, 'FuncCall'),
      guard: findings(type, body as Node, raw.stmt),
    };
  });
  return { ok: true, statements };
}

/** A parse node is a one-key object: `{ DeleteStmt: { … } }`. */
function only(n: Node): [string, unknown] {
  const k = Object.keys(n)[0]!;
  return [k, n[k]];
}

function findings(type: string, body: Node, root: Node): GuardFinding[] {
  const out: GuardFinding[] = [];
  if (type.startsWith('Drop')) out.push(...dropFindings(type, body));
  if (type === 'TruncateStmt') {
    for (const r of (body.relations as Node[] | undefined) ?? []) {
      const rel = rangeVar(r.RangeVar as Node);
      out.push({ kind: 'truncate', target: display(rel), objectType: null, relation: rel });
    }
  }
  if (type === 'AlterTableStmt') {
    const rel = rangeVar(body.relation as Node);
    for (const c of (body.cmds as Node[] | undefined) ?? []) {
      const cmd = c.AlterTableCmd as Node | undefined;
      if (cmd?.subtype === 'AT_DropColumn') {
        out.push({ kind: 'drop_column', target: `${display(rel)}.${String(cmd.name)}`, objectType: null, relation: rel });
      }
    }
  }
  walk(root, (t, n) => {
    if ((t === 'DeleteStmt' || t === 'UpdateStmt') && n.whereClause === undefined) {
      const rel = rangeVar(n.relation as Node);
      out.push({ kind: t === 'DeleteStmt' ? 'delete_all' : 'update_all', target: display(rel), objectType: null, relation: rel });
    }
  });
  return out;
}

function dropFindings(type: string, body: Node): GuardFinding[] {
  if (type === 'DropStmt') {
    const removeType = String(body.removeType ?? '');
    const objectType = removeType === 'OBJECT_MATVIEW'
      ? 'materialized view'
      : removeType.replace(/^OBJECT_/, '').toLowerCase().replace(/_/g, ' ');
    return ((body.objects as Node[] | undefined) ?? []).map((o) => {
      const parts = nameParts(o);
      const relation = removeType === 'OBJECT_TABLE' && parts.length > 0
        ? { schema: parts.length >= 2 ? parts[parts.length - 2]! : null, name: parts[parts.length - 1]! }
        : null;
      return { kind: 'drop' as const, target: parts.length ? parts.join('.') : null, objectType, relation };
    });
  }
  if (type === 'DropdbStmt') return [{ kind: 'drop', target: String(body.dbname ?? '') || null, objectType: 'database', relation: null }];
  const objectType = type === 'DropOwnedStmt' ? 'everything owned by' : type.replace(/^Drop/, '').replace(/Stmt$/, '').toLowerCase();
  const roles = body.roles as Node[] | undefined;
  if (roles?.length) return roles.map((r) => ({ kind: 'drop' as const, target: roleName(r.RoleSpec as Node), objectType, relation: null }));
  const named = ['subname', 'tablespacename', 'servername'].map((k) => body[k]).find((v) => typeof v === 'string');
  return [{ kind: 'drop', target: (named as string | undefined) ?? null, objectType, relation: null }];
}

/** The name parts of a DROP's object: a List of Strings, a String, a TypeName, or an ObjectWithArgs. */
function nameParts(o: Node): string[] {
  const strings = (items: unknown) => ((items as Node[] | undefined) ?? [])
    .map((i) => (i.String as Node | undefined)?.sval).filter((s): s is string => typeof s === 'string');
  if (o.List) return strings((o.List as Node).items);
  if (o.String) return [String((o.String as Node).sval)];
  if (o.TypeName) return strings((o.TypeName as Node).names);
  if (o.ObjectWithArgs) return strings((o.ObjectWithArgs as Node).objname);
  return [];
}

function roleName(r: Node | undefined): string | null {
  if (!r) return null;
  if (typeof r.rolename === 'string') return r.rolename;
  return String(r.roletype ?? '').replace(/^ROLESPEC_/, '').toLowerCase() || null;
}

function rangeVar(r: Node | undefined): { schema: string | null; name: string } | null {
  if (!r || typeof r.relname !== 'string') return null;
  return { schema: typeof r.schemaname === 'string' ? r.schemaname : null, name: r.relname };
}

function display(rel: { schema: string | null; name: string } | null): string | null {
  if (!rel) return null;
  return rel.schema ? `${rel.schema}.${rel.name}` : rel.name;
}

/** EXPLAIN runs its statement only with ANALYZE (an option with no argument, or one that isn't false/off/0). */
function explainRuns(e: Node): boolean {
  for (const o of (e.options as Node[] | undefined) ?? []) {
    const d = o.DefElem as Node | undefined;
    if (d?.defname !== 'analyze') continue;
    const arg = d.arg as Node | undefined;
    if (!arg) return true;
    if (arg.String) return !['false', 'off', '0', 'no'].includes(String((arg.String as Node).sval).toLowerCase());
    if (arg.Integer) return Number((arg.Integer as Node).ival ?? 0) !== 0;    // a zero ival is left out of the tree
    if (arg.Boolean) return (arg.Boolean as Node).boolval === true;
    return true;
  }
  return false;
}

/** Visits every parse node (`{ Type: body }`) under `n`, skipping what an EXPLAIN without ANALYZE never runs. */
function walk(root: unknown, visit: (type: string, body: Node) => void): void {
  // Its own stack, not recursion: thousands of chained operators nest as deep as they are many.
  const todo: unknown[] = [root];
  while (todo.length > 0) {
    const n = todo.pop();
    if (!n || typeof n !== 'object') continue;
    const inside: unknown[] = [];
    for (const [k, v] of Object.entries(n)) {
      if (/^[A-Z]/.test(k) && v && typeof v === 'object' && !Array.isArray(v)) {
        if (k === 'ExplainStmt' && !explainRuns(v as Node)) continue;
        visit(k, v as Node);
      }
      inside.push(v);
    }
    for (let i = inside.length - 1; i >= 0; i--) todo.push(inside[i]);   // so what is written first is visited first
  }
}

function contains(root: Node, type: string): boolean {
  let found = false;
  walk(root, (t) => { if (t === type) found = true; });
  return found;
}

function writesOrLocks(root: Node): boolean {
  let found = false;
  walk(root, (t, n) => {
    if (t === 'InsertStmt' || t === 'UpdateStmt' || t === 'DeleteStmt' || t === 'MergeStmt') found = true;
    if (t === 'SelectStmt' && (n.intoClause !== undefined || n.lockingClause !== undefined)) found = true;
  });
  return found;
}

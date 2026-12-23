import type { GuardHit } from '@basalt/shared';
import type pg from 'pg';
import type { Config } from '../config.js';
import { PARSER_MAJOR, type Analysis, type GuardFinding } from './analyze.js';
import { extendedQuery, withReadOnlySession, type ProjectLogin } from './connect.js';

/** What the guard dialog shows of a statement. */
export const HIT_TEXT_CHARS = 2048;
/** Counting a never-analysed table stops here; the dialog shows "100,000+". */
export const COUNT_CAP = 100_001;
const GUARD_TIMEOUT_MS = 5000;

/** A hit before its estimate; `relation` is what estimateHits measures (the response leaves it out). */
export interface PendingHit extends Omit<GuardHit, 'estimate'> { relation: GuardFinding['relation'] }

const cut = (text: string) => Array.from(text.trim()).slice(0, HIT_TEXT_CHARS).join('');

/**
 * What must be confirmed before a Read & write run. Text with a syntax error is sent whole (Postgres reports it),
 * unless Postgres might well read it: a server newer than the parser may know the syntax, and a parser that gave up
 * says nothing about the text. Then it asks.
 */
export function guardHits(analysis: Analysis, text: string, serverMajor: number, readOnly: boolean): PendingHit[] {
  if (readOnly) return [];
  if (!analysis.ok) {
    return analysis.gaveUp || serverMajor > PARSER_MAJOR
      ? [{ statementIndex: null, kind: 'unreadable', text: cut(text), target: null, objectType: null, relation: null }]
      : [];
  }
  return analysis.statements.flatMap((s) => s.guard.map((g): PendingHit => ({
    statementIndex: s.index, kind: g.kind, text: cut(s.text), target: g.target, objectType: g.objectType, relation: g.relation,
  })));
}

/**
 * Adds each hit's estimated row count, in one read-only session. Any estimate that can't be made (a table created
 * earlier in the same run, a timeout) is null; this never throws for a Postgres failure.
 */
export async function estimateHits(config: Config, login: ProjectLogin, analysis: Analysis, hits: PendingHit[]): Promise<GuardHit[]> {
  const bare = (h: PendingHit, estimate: number | null): GuardHit => {
    const { relation: _relation, ...rest } = h;
    return { ...rest, estimate };
  };
  if (!hits.some(measurable)) return hits.map((h) => bare(h, null));
  try {
    return await withReadOnlySession(config, login, { applicationName: 'basalt-sql-guard', statementTimeoutMs: GUARD_TIMEOUT_MS }, async (c) => {
      const out: GuardHit[] = [];
      for (const h of hits) {
        // Each estimate in its own savepoint, so one failure (a missing table) leaves the session usable.
        await c.query('savepoint basalt_estimate');
        let estimate: number | null = null;
        try {
          estimate = await estimateOne(c, analysis, h);
          await c.query('release savepoint basalt_estimate');
        } catch {
          await c.query('rollback to savepoint basalt_estimate').catch(() => {});
        }
        out.push(bare(h, estimate));
      }
      return out;
    });
  } catch {
    return hits.map((h) => bare(h, null));
  }
}

function measurable(h: PendingHit): boolean {
  return h.kind === 'delete_all' || h.kind === 'update_all' || h.relation !== null;
}

async function estimateOne(c: pg.Client, analysis: Analysis, h: PendingHit): Promise<number | null> {
  if (h.kind === 'delete_all' || h.kind === 'update_all') {
    if (!analysis.ok || h.statementIndex === null) return null;
    const statement = analysis.statements[h.statementIndex]!.text;
    const [row] = await extendedQuery(c, `EXPLAIN (FORMAT JSON) ${statement}`);
    return modifyRows(JSON.parse(row?.[0] ?? '[]'));
  }
  if (!h.relation) return null;
  const qualified = h.relation.schema
    ? `${c.escapeIdentifier(h.relation.schema)}.${c.escapeIdentifier(h.relation.name)}`
    : c.escapeIdentifier(h.relation.name);
  const [found] = await extendedQuery(c,
    `select c.reltuples::pg_catalog.float8::pg_catalog.text, n.nspname, c.relname
     from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid operator(pg_catalog.=) c.relnamespace
     where c.oid operator(pg_catalog.=) pg_catalog.to_regclass($1::pg_catalog.text)`,
    [qualified]);
  if (!found) return null;
  const reltuples = Number(found[0]);
  if (reltuples >= 0) return Math.round(reltuples);
  // Never analysed (reltuples is -1): count, up to the cap.
  const name = `${c.escapeIdentifier(found[1]!)}.${c.escapeIdentifier(found[2]!)}`;
  const [n] = await extendedQuery(c, `select pg_catalog.count(*)::pg_catalog.text from (select 1 from ${name} limit ${COUNT_CAP}) s`);
  return Number(n?.[0] ?? 0);
}

interface PlanNode { 'Node Type'?: string; 'Plan Rows'?: number; Plans?: PlanNode[] }

/** The planner's row estimate for the first ModifyTable (depth-first): its first child's Plan Rows. */
function modifyRows(explain: Array<{ Plan?: PlanNode }>): number | null {
  const visit = (n: PlanNode | undefined): number | null => {
    if (!n) return null;
    if (n['Node Type'] === 'ModifyTable') {
      const rows = n.Plans?.[0]?.['Plan Rows'];
      return typeof rows === 'number' ? Math.round(rows) : null;
    }
    for (const child of n.Plans ?? []) {
      const r = visit(child);
      if (r !== null) return r;
    }
    return null;
  };
  return visit(explain[0]?.Plan);
}

import type { SqlExplainResult } from '@basalt/shared';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import { codePointToCharOffset, type Analysis } from './analyze.js';
import { extendedQuery, isOpenFailure, withReadOnlySession, type ProjectLogin } from './connect.js';
import { toSqlError } from './runner.js';

export const EXPLAINABLE = ['SelectStmt', 'InsertStmt', 'UpdateStmt', 'DeleteStmt', 'MergeStmt'] as const;
const PREFIX = 'EXPLAIN (FORMAT TEXT) ';

/** The plan of one statement, without running it, in a read-only session. The query's own failure is `error`; a failed login throws. */
export async function explain(config: Config, login: ProjectLogin, analysis: Analysis, timeoutMs: number): Promise<SqlExplainResult> {
  const s = analysis.ok && analysis.statements.length === 1 ? analysis.statements[0]! : null;
  if (!s || !(EXPLAINABLE as readonly string[]).includes(s.type)) {
    throw new AppError(400, 'not_explainable', 'Explain works on one SELECT, INSERT, UPDATE, DELETE or MERGE at a time.');
  }
  try {
    const rows = await withReadOnlySession(config, login, { applicationName: 'basalt-sql-explain', statementTimeoutMs: timeoutMs },
      (c) => extendedQuery(c, PREFIX + s.text));
    return { plan: rows.map((r) => r[0] ?? ''), error: null };
  } catch (e) {
    if (isOpenFailure(e)) throw e;
    const error = toSqlError(e, null, true);
    error.statementIndex = 0;
    const at = Number((e as { position?: string }).position) - 1 - PREFIX.length;   // characters into the statement
    error.position = Number.isFinite(at) && at >= 0 ? s.offset + codePointToCharOffset(s.text, at) : null;
    return { plan: null, error };
  }
}

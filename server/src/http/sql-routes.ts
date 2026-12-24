import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { SavedQuery, SqlExplainResult, SqlHistoryPage, SqlRunResult, SqlSchema, TableRowsResult } from '@basalt/shared';
import { MAX_PAGE } from '../sql/browse.js';
import type { RouteDeps } from './app.js';
import { requireAdmin } from './security.js';

const RUN_TEXT_CHARS = 1_000_000;
const SAVED_SQL_CHARS = 100_000;

const params = z.object({ name: z.string() });
const savedParams = z.object({ name: z.string(), id: z.coerce.number().int().positive() });
const runId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'A run id is 8–64 letters, digits, - or _.');
const runBody = z.object({
  runId, sql: z.string().max(RUN_TEXT_CHARS, 'A query can be at most 1,000,000 characters.'),
  readOnly: z.boolean(), confirmName: z.string().max(200).optional(),
});
const sqlBody = z.object({ sql: z.string().max(RUN_TEXT_CHARS, 'A query can be at most 1,000,000 characters.') });
const exportBody = sqlBody.extend({ format: z.enum(['csv', 'json']) });
const savedName = z.string().trim().min(1, "A saved query's name is 1–80 characters.").max(80, "A saved query's name is 1–80 characters.");
const savedSql = z.string().max(SAVED_SQL_CHARS, 'A saved query can be at most 100,000 characters.');
const createSaved = z.object({ name: savedName, sql: savedSql });
const patchSaved = z.object({ name: savedName.optional(), sql: savedSql.optional() });
const identifier = z.string().min(1).max(63);
const rowsBody = z.object({
  schema: identifier, name: identifier,
  page: z.number().int().min(1).max(MAX_PAGE),
  sort: z.object({ column: identifier, desc: z.boolean() }).nullable(),
  filters: z.array(z.object({
    column: identifier, op: z.enum(['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'contains', 'starts', 'null', 'notnull']),
    value: z.string().max(10_000, 'A filter value can be at most 10,000 characters.'),
  })).max(10, 'Use at most 10 filters.'),
});
const historyQuery = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export function registerSqlRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { sql } = deps;
  const guard = { preHandler: requireAdmin };

  app.post('/api/projects/:name/sql/run', { ...guard, bodyLimit: 4 * 1024 * 1024 }, async (req, reply): Promise<SqlRunResult> => {
    const { name } = params.parse(req.params);
    const body = runBody.parse(req.body);
    // The browser tab closed (or the request was aborted) before the answer: stop the query rather than let it run on.
    let gone = false;
    reply.raw.on('close', () => {
      if (reply.raw.writableFinished) return;
      gone = true;
      void sql.cancel(name, body.runId).catch(() => {});
    });
    return sql.run(name, body, { ip: req.ip, gone: () => gone });
  });

  app.post('/api/projects/:name/sql/cancel', guard, async (req, reply) => {
    const { name } = params.parse(req.params);
    await sql.cancel(name, z.object({ runId }).parse(req.body).runId);
    return reply.code(204).send();
  });

  app.post('/api/projects/:name/sql/explain', guard, async (req): Promise<SqlExplainResult> =>
    sql.explain(params.parse(req.params).name, sqlBody.parse(req.body).sql));

  app.get('/api/projects/:name/sql/schema', guard, async (req): Promise<SqlSchema> => sql.schema(params.parse(req.params).name));

  // A POST, so the filters' values stay out of addresses and access logs.
  app.post('/api/projects/:name/tables/rows', guard, async (req): Promise<TableRowsResult> =>
    sql.browse(params.parse(req.params).name, rowsBody.parse(req.body)));

  app.post('/api/projects/:name/sql/export', guard, async (req, reply) => {
    const body = exportBody.parse(req.body);
    const { stream, filename, contentType } = await sql.exportQuery(params.parse(req.params).name, body.sql, body.format);
    return reply
      .header('content-type', contentType)
      .header('content-disposition', `attachment; filename="${filename}"`)
      .send(stream);
  });

  app.get('/api/projects/:name/sql/saved', guard, async (req): Promise<SavedQuery[]> => sql.listSaved(params.parse(req.params).name));

  app.post('/api/projects/:name/sql/saved', guard, async (req, reply): Promise<SavedQuery> => {
    const saved = await sql.createSaved(params.parse(req.params).name, createSaved.parse(req.body));
    reply.code(201);
    return saved;
  });

  app.patch('/api/projects/:name/sql/saved/:id', guard, async (req): Promise<SavedQuery> => {
    const { name, id } = savedParams.parse(req.params);
    return sql.updateSaved(name, id, patchSaved.parse(req.body));
  });

  app.delete('/api/projects/:name/sql/saved/:id', guard, async (req, reply) => {
    const { name, id } = savedParams.parse(req.params);
    await sql.deleteSaved(name, id);
    return reply.code(204).send();
  });

  app.get('/api/projects/:name/sql/history', guard, async (req): Promise<SqlHistoryPage> => {
    const q = historyQuery.parse(req.query);
    return sql.history(params.parse(req.params).name, { limit: q.limit, ...(q.before === undefined ? {} : { before: q.before }) });
  });
}

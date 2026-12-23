import type { SqlSchema, SqlSchemaColumn, SqlSchemaTable } from '@basalt/shared';
import type { Config } from '../config.js';
import { extendedQuery, withReadOnlySession, type ProjectLogin } from './connect.js';
import { typeLabel } from './types.js';

export const SCHEMA_LIMIT = 1000;
const SCHEMA_TIMEOUT_MS = 5000;

const KINDS: Record<string, SqlSchemaTable['kind']> = { r: 'table', p: 'partitioned', v: 'view', m: 'materialized', f: 'foreign' };

// Every catalog object is schema-qualified (operators too): the project role controls its own search_path.
const RELATIONS = `
  select c.oid::pg_catalog.int8::pg_catalog.text, n.nspname, c.relname, c.relkind::pg_catalog.text,
         c.reltuples::pg_catalog.float8::pg_catalog.text
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid operator(pg_catalog.=) c.relnamespace
  where c.relkind operator(pg_catalog.=) any (array['r', 'p', 'v', 'm', 'f']::pg_catalog."char"[])
    and n.nspname operator(pg_catalog.<>) all (array['pg_catalog', 'information_schema']::pg_catalog.name[])
    and not pg_catalog.starts_with(n.nspname::pg_catalog.text, 'pg_toast')
    and not pg_catalog.starts_with(n.nspname::pg_catalog.text, 'pg_temp')
  order by (n.nspname operator(pg_catalog.<>) 'public'), n.nspname, c.relname
  limit ${SCHEMA_LIMIT + 1}`;

const COLUMNS = `
  select a.attrelid::pg_catalog.int8::pg_catalog.text, a.attname, pg_catalog.format_type(a.atttypid, NULL),
         a.attnotnull::pg_catalog.text,
         exists (select 1 from pg_catalog.pg_index i
                 where i.indrelid operator(pg_catalog.=) a.attrelid and i.indisprimary
                   and a.attnum operator(pg_catalog.=) any (i.indkey))::pg_catalog.text
  from pg_catalog.pg_attribute a
  where a.attrelid operator(pg_catalog.=) any ($1::pg_catalog.oid[])
    and a.attnum operator(pg_catalog.>) 0 and not a.attisdropped
  order by a.attrelid, a.attnum`;

/** The schema panel: tables, views and their columns, `public` first. */
export async function readSchema(config: Config, login: ProjectLogin): Promise<SqlSchema> {
  return withReadOnlySession(config, login, { applicationName: 'basalt-sql-schema', statementTimeoutMs: SCHEMA_TIMEOUT_MS }, async (c) => {
    const rels = await extendedQuery(c, RELATIONS);
    const truncated = rels.length > SCHEMA_LIMIT;
    const kept = rels.slice(0, SCHEMA_LIMIT);
    const byOid = new Map<string, SqlSchemaTable>();
    const tables = kept.map(([oid, schema, name, relkind, reltuples]): SqlSchemaTable => {
      const kind = KINDS[relkind!]!;
      const est = Number(reltuples);
      const table: SqlSchemaTable = {
        schema: schema!, name: name!, kind, columns: [],
        rowEstimate: kind !== 'view' && Number.isFinite(est) && est >= 0 ? Math.round(est) : null,
      };
      byOid.set(oid!, table);
      return table;
    });
    if (tables.length) {
      const cols = await extendedQuery(c, COLUMNS, [`{${[...byOid.keys()].join(',')}}`], 200_000);
      for (const [oid, name, type, notNull, pk] of cols) {
        const col: SqlSchemaColumn = { name: name!, type: typeLabel(type!), nullable: notNull !== 'true', primaryKey: pk === 'true' };
        byOid.get(oid!)?.columns.push(col);
      }
    }
    return { tables, truncated };
  });
}

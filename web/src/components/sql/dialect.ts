import { PostgreSQL, SQLDialect } from '@codemirror/lang-sql';

/**
 * Postgres 18's own keywords (`select word from pg_get_keywords()`), without the functions below and without words that are
 * mostly column names (action, class, content, data, …). The stock dialect also colours 331 words Postgres doesn't treat as
 * keywords at all, `id`, `message` and `token` among them.
 */
const KEYWORDS =
  'abort absent absolute access add admin after aggregate all also alter always analyse analyze and any array as asc asensitive'
  + ' assertion assignment asymmetric at atomic attach attribute authorization backward before begin between bigint binary bit boolean'
  + ' both breadth by cache call called cascade cascaded case cast catalog chain char character characteristics check checkpoint close'
  + ' cluster collate collation column columns comment comments commit committed compression concurrently conditional configuration'
  + ' conflict connection constraint constraints continue conversion copy cost create cross csv cube current current_catalog'
  + ' current_date current_role current_schema current_time current_timestamp current_user cursor cycle database deallocate dec'
  + ' decimal declare default defaults deferrable deferred definer delete delimiter delimiters depends depth desc detach dictionary'
  + ' disable discard distinct do domain double drop each else empty enable encoding encrypted end enforced enum error escape event'
  + ' except exclude excluding exclusive execute exists explain expression extension external extract false family fetch filter'
  + ' finalize first float following for force foreign forward freeze from full function functions generated global grant granted'
  + ' group grouping groups handler having header hold identity if ilike immediate immutable implicit import in include including'
  + ' increment indent index indexes inherit inherits initially inline inner inout insensitive insert instead int integer intersect'
  + ' interval into invoker is isnull isolation join json json_array json_arrayagg json_exists json_object json_objectagg json_query'
  + ' json_scalar json_serialize json_table json_value keep key keys language large last lateral leading leakproof like limit listen'
  + ' load local localtime localtimestamp lock locked logged mapping match matched materialized maxvalue merge merge_action method'
  + ' minvalue move national natural nchar nested new next nfc nfd nfkc nfkd no none normalize normalized not nothing notify notnull'
  + ' nowait null nulls numeric object objects of off offset oids old omit on only operator option options or order ordinality others'
  + ' out outer over overlaps overlay overriding owned owner parallel parameter parser partial partition passing password period'
  + ' placing plans policy position preceding precision prepare prepared preserve primary prior privileges procedural procedure'
  + ' procedures program publication quote quotes range read real reassign recursive ref references referencing refresh reindex'
  + ' relative release rename repeatable replica reset restart restrict return returning returns revoke role rollback rollup routine'
  + ' routines row rows rule savepoint scalar schema schemas scroll search security select sequence sequences serializable server'
  + ' session session_user set setof sets share show similar simple skip smallint snapshot some sql stable standalone start statement'
  + ' statistics stdin stdout storage stored strict string strip subscription support symmetric sysid system system_user table tables'
  + ' tablesample tablespace temp template temporary text then ties time timestamp to trailing transaction transform treat trigger'
  + ' true truncate trusted type types uescape unbounded uncommitted unconditional unencrypted union unique unknown unlisten unlogged'
  + ' until update user using vacuum valid validate validator values varchar variadic varying verbose view views virtual volatile when'
  + ' where whitespace window with within without work wrapper write xml xmlattributes xmlconcat xmlelement xmlexists xmlforest'
  + ' xmlnamespaces xmlparse xmlpi xmlroot xmlserialize xmltable yes zone';

/** Functions people reach for: coloured as functions, and offered as completions. */
const FUNCTIONS =
  'abs age any_value array_agg array_length array_position array_to_string avg bool_and bool_or btrim cardinality ceil char_length'
  + ' clock_timestamp coalesce concat concat_ws corr count cume_dist current_setting currval date_bin date_part date_trunc dense_rank'
  + ' encode exp first_value floor format gen_random_uuid generate_series greatest initcap json_agg json_build_object json_object_agg'
  + ' jsonb_agg jsonb_array_elements jsonb_build_object jsonb_each jsonb_object_agg jsonb_set jsonb_typeof lag last_value lead least'
  + ' left length ln log lower lpad ltrim make_date max md5 min mod mode nextval now nth_value ntile nullif octet_length percent_rank'
  + ' percentile_cont percentile_disc pg_relation_size pg_size_pretty pg_sleep pg_table_size pg_total_relation_size power random rank'
  + ' regexp_match regexp_matches regexp_replace regexp_split_to_table repeat replace reverse right round row_number row_to_json rpad'
  + ' rtrim setval sign split_part sqrt starts_with stddev string_agg string_to_array strpos substr substring sum to_char to_date'
  + ' to_json to_jsonb to_number to_timestamp trim trunc unnest upper variance width_bucket';

const types = new Set(PostgreSQL.spec.types!.split(' '));

/** Postgres, as the editor colours and completes it. */
export const sqlDialect = SQLDialect.define({
  ...PostgreSQL.spec,
  keywords: KEYWORDS.split(' ').filter((w) => !types.has(w)).join(' '),
  builtin: FUNCTIONS,
});

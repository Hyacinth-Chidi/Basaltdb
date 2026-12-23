/** `pg_catalog.format_type(oid, NULL)` names shortened to what people type (Global Constraints' table). */
const ALIASES: Record<string, string> = {
  'integer': 'int',
  'smallint': 'smallint',
  'timestamp with time zone': 'timestamptz',
  'timestamp without time zone': 'timestamp',
  'time with time zone': 'timetz',
  'time without time zone': 'time',
  'character varying': 'varchar',
  'character': 'char',
  'double precision': 'float8',
  'boolean': 'bool',
};

export function typeLabel(formatType: string): string {
  const m = /^(.*?)((?:\[\])*)$/.exec(formatType)!;
  const base = m[1]!;
  return (ALIASES[base] ?? base) + m[2]!;
}

/** The longest prefix of `text` that is at most `maxBytes` of UTF-8; never splits a character. */
export function cutUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;   // buf[end] continues the character that started before it
  return buf.subarray(0, end).toString('utf8');
}

// CSV per RFC 4180, as the web's lib/sql-text writes it (shared/fixtures/csv-cases.json is the source of truth):
// comma-separated, \r\n line ends, no BOM; NULL is an empty unquoted field, an empty string is "".

const NEEDS_QUOTES = /[",\r\n]|^ | $/;

export function csvField(v: string | null): string {
  if (v === null) return '';
  if (v === '') return '""';
  return NEEDS_QUOTES.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function csvRow(values: Array<string | null>): string {
  return `${values.map(csvField).join(',')}\r\n`;
}

/** Object keys for a JSON export: a repeated column name gets _2, _3, … in order. */
export function jsonKeys(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((n) => {
    const k = (seen.get(n) ?? 0) + 1;
    seen.set(n, k);
    return k === 1 ? n : `${n}_${k}`;
  });
}

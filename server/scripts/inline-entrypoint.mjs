// Copies deploy/pg/entrypoint.sh into deploy/docker-compose.yml (configs → pg-entrypoint). Run it after changing the
// script: npm run inline-entrypoint -w server. server/test/compose.test.ts checks that the two are the same.
import { readFileSync, writeFileSync } from 'node:fs';

const at = (p) => new URL(`../../deploy/${p}`, import.meta.url);
const compose = readFileSync(at('docker-compose.yml'), 'utf8');
const script = readFileSync(at('pg/entrypoint.sh'), 'utf8');
const MARK = '  pg-entrypoint:\n    content: |\n';
const start = compose.indexOf(MARK);
if (start === -1) throw new Error('docker-compose.yml has no pg-entrypoint config');
// Compose reads `$` as a variable; `$$` is a plain one. The block is the end of the file.
const block = script.replaceAll('$', '$$$$').trimEnd().split('\n').map((l) => (l === '' ? '' : `      ${l}`)).join('\n');
writeFileSync(at('docker-compose.yml'), `${compose.slice(0, start)}${MARK}${block}\n`);

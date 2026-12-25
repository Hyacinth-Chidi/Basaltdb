import type { Readable } from 'node:stream';
import { DrError, restoreFromStorage, type DrOptions, type DrResult } from '../backups/disaster-recovery.js';
import { LocalPgTools } from '../backups/pg-tools.js';
import { r2Endpoint } from '../backups/settings.js';
import { ConfigError, loadConfig, type Config } from '../config.js';

export interface DrArgs {
  /** Cloudflare R2's, which gave the endpoint; null for other S3 storage. */
  accountId: string | null;
  endpoint: string; bucket: string; region: string; prefix: string; accessKeyId: string; forcePathStyle: boolean; withoutKey: boolean;
}

/** The one place a storage secret comes from the environment: this command rebuilds the database that holds it. */
export const SECRET_ENV = 'BASALT_RESTORE_SECRET_ACCESS_KEY';
/** The dashboard's container, whatever Dokploy or Compose called it. */
const CONTAINER = '$(docker ps -qf label=com.docker.compose.service=basalt-app)';
export const RESTART_LINE = `Restart the dashboard now: docker restart ${CONTAINER}`;
export const DR_USAGE = `Usage: basalt restore-from-storage (--account-id <id> | --endpoint <url> [--region <region>])
         --bucket <bucket> --access-key-id <id> [--prefix <folder/>] [--path-style true|false] [--without-key]

Rebuilds this fresh install from the backups in cloud storage, after the VPS they came from was lost.
--account-id is Cloudflare R2's (it gives the endpoint); other S3 storage takes --endpoint and --region (default auto).
The secret access key is read from ${SECRET_ENV}, or else from the first line of stdin:
  printf '%s\\n' "$S3_SECRET" | docker exec -i ${CONTAINER} basalt restore-from-storage --account-id … --bucket … --access-key-id …
`;

const VALUE_FLAGS = new Set(['account-id', 'endpoint', 'bucket', 'access-key-id', 'region', 'prefix', 'path-style']);
const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const MAX_SECRET_BYTES = 4096;

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname !== '';
  } catch {
    return false;
  }
}

/**
 * `--flag value` or `--flag=value`. --account-id (R2, which gives the endpoint) or --endpoint, plus --bucket and
 * --access-key-id, are required; --region defaults to auto, --prefix to none, --path-style to true.
 */
export function parseDrArgs(argv: string[]): DrArgs | { error: string } {
  const values = new Map<string, string>();
  let withoutKey = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('-')) return { error: `Unexpected argument: ${arg}` };
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const name = flag.slice(2);
    if (flag === '--without-key') {
      if (inline !== undefined) return { error: '--without-key takes no value' };
      withoutKey = true;
      continue;
    }
    if (!flag.startsWith('--') || !VALUE_FLAGS.has(name)) return { error: `Unknown option: ${flag}` };
    if (values.has(name)) return { error: `${flag} was given twice` };
    let value = inline;
    if (value === undefined) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) return { error: `${flag} needs a value` };
      value = next;
      i++;
    }
    values.set(name, value);
  }

  const accountId = values.get('account-id');
  const endpointArg = values.get('endpoint');
  if (accountId === undefined && endpointArg === undefined) return { error: 'Give --account-id (Cloudflare R2) or --endpoint (other S3 storage)' };
  if (accountId !== undefined && endpointArg !== undefined) return { error: 'Give --account-id (Cloudflare R2) or --endpoint (other S3 storage), not both' };
  let endpoint: string;
  if (accountId !== undefined) {
    if (!ACCOUNT_ID.test(accountId)) return { error: '--account-id must be the 32-character Account ID from the Cloudflare dashboard (digits and a–f)' };
    endpoint = r2Endpoint(accountId);
  } else {
    if (!isHttpUrl(endpointArg!)) return { error: '--endpoint must be a URL such as https://s3.example.com' };
    endpoint = endpointArg!;
  }
  for (const name of ['bucket', 'access-key-id']) {
    if ((values.get(name) ?? '') === '') return { error: `--${name} is required` };
  }
  const region = values.get('region') ?? 'auto';
  if (region === '') return { error: '--region needs a value' };
  const prefix = values.get('prefix') ?? '';
  // As the storage settings take it: a folder ends with /.
  if (prefix !== '' && !prefix.endsWith('/')) return { error: '--prefix must be empty or a folder ending with /, such as basalt/' };
  const pathStyle = values.get('path-style') ?? 'true';
  if (pathStyle !== 'true' && pathStyle !== 'false') return { error: '--path-style must be true or false' };
  return {
    accountId: accountId ?? null, endpoint, bucket: values.get('bucket')!, region, prefix, accessKeyId: values.get('access-key-id')!,
    forcePathStyle: pathStyle === 'true', withoutKey,
  };
}

/** The first line (up to 4 KiB) of a stream, without its line ending. */
async function firstLine(stream: Readable): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    const nl = bytes.indexOf(0x0a);
    const part = nl === -1 ? bytes : bytes.subarray(0, nl);
    chunks.push(part);
    size += part.length;
    if (size > MAX_SECRET_BYTES) return null;
    if (nl !== -1) break; // leaving the loop destroys the stream: nothing more is read
  }
  return Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
}

/**
 * The storage's secret access key: BASALT_RESTORE_SECRET_ACCESS_KEY, or else one line from stdin, `waiting` called
 * just before stdin is read. A terminal isn't read (the secret would show as it is typed): nothing given is an error.
 */
export async function readSecret(
  env: Record<string, string | undefined>, stdin: Readable & { isTTY?: boolean }, waiting: () => void = () => {},
): Promise<string | { error: string }> {
  const fromEnv = env[SECRET_ENV];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const missing = {
    error: `Give the storage's secret access key in ${SECRET_ENV}, or on stdin:\n`
      + `  printf '%s\\n' "$S3_SECRET" | docker exec -i ${CONTAINER} basalt restore-from-storage …`,
  };
  if (stdin.isTTY === true) return missing;
  waiting();
  const line = await firstLine(stdin);
  if (line === null) return { error: `The secret access key on stdin is longer than ${MAX_SECRET_BYTES} bytes` };
  return line === '' ? missing : line;
}

export interface CliIo {
  env: Record<string, string | undefined>;
  stdin: Readable & { isTTY?: boolean };
  out: (text: string) => void;
  err: (text: string) => void;
}

export const READING_STDIN = 'Reading the secret access key from stdin…';

/**
 * `basalt restore-from-storage …`: the exit code (0 done, 1 failed or refused, 2 bad usage). `restore` is
 * restoreFromStorage, replaceable in tests.
 */
export async function runRestoreFromStorage(
  argv: string[], io: CliIo, restore: (o: DrOptions) => Promise<DrResult> = restoreFromStorage,
): Promise<number> {
  const args = parseDrArgs(argv);
  if ('error' in args) {
    io.err(`${args.error}\n\n${DR_USAGE}`);
    return 2;
  }
  let config: Config;
  try {
    config = loadConfig(io.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      io.err(`${e.message}\n`);
      return 1;
    }
    throw e;
  }
  const secret = await readSecret(io.env, io.stdin, () => io.err(`${READING_STDIN}\n`));
  if (typeof secret !== 'string') {
    io.err(`${secret.error}\n`);
    return 2;
  }
  const { withoutKey, accountId, ...remote } = args;
  try {
    await restore({
      config, storage: { ...remote, secretAccessKey: secret }, accountId, tools: new LocalPgTools(config), withoutKey,
      log: (line) => io.out(`${line}\n`),
    });
  } catch (e) {
    // restoreFromStorage rejects only with a DrError, whose message never carries the secret.
    io.err(`${e instanceof DrError ? e.message : 'Disaster recovery stopped unexpectedly'}\n`);
    return 1;
  }
  io.out(`${RESTART_LINE}\n`);
  return 0;
}

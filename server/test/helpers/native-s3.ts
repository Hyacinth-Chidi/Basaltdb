import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * An in-memory S3 for tests on a machine without Docker (BASALT_TEST_PG_HOME), in place of MinIO. It answers only what
 * ObjectStore and the tests send (put, get, delete, list, multipart, create bucket), and checks each SigV4 signature, so a
 * wrong key or secret is refused as MinIO refuses it.
 */
export interface NativeS3 { url: string; addUser(accessKeyId: string, secret: string): void; stop(): Promise<void> }

const hmac = (key: string | Buffer, s: string): Buffer => createHmac('sha256', key).update(s).digest();
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const enc = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function signed(req: IncomingMessage, url: URL, users: Map<string, string>): boolean {
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/
    .exec(req.headers.authorization ?? '');
  const secret = m && users.get(m[1]!);
  if (!m || secret === undefined || secret === null) return false;
  const [, , day, region, names, signature] = m as unknown as string[];
  const headers = names!.split(';').map((n) => `${n}:${String(req.headers[n] ?? '').trim()}\n`).join('');
  const query = [...url.searchParams].map(([k, v]) => `${enc(k)}=${enc(v)}`).sort().join('&');
  const canonical = [req.method, url.pathname, query, headers, names, req.headers['x-amz-content-sha256']].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', req.headers['x-amz-date'], `${day}/${region}/s3/aws4_request`, sha(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day!), region!), 's3'), 'aws4_request');
  return hmac(key, toSign).toString('hex') === signature;
}

export async function startNativeS3(accessKeyId: string, secret: string): Promise<NativeS3> {
  const users = new Map([[accessKeyId, secret]]);
  const buckets = new Map<string, Map<string, Buffer>>();
  const uploads = new Map<string, { bucket: string; key: string; parts: Map<number, Buffer> }>();

  const xml = (res: ServerResponse, status: number, body: string): void => {
    res.writeHead(status, { 'content-type': 'application/xml' }).end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
  };
  const fail = (res: ServerResponse, status: number, code: string): void => xml(res, status, `<Error><Code>${code}</Code><Message>${code}</Message></Error>`);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, 'http://s3');
    if (!signed(req, url, users)) return fail(res, 403, 'SignatureDoesNotMatch');
    const [, name = '', ...rest] = url.pathname.split('/');
    const key = decodeURIComponent(rest.join('/'));
    const q = url.searchParams;
    if (key === '' && req.method === 'PUT') {
      buckets.set(name, new Map());
      return void res.writeHead(200).end();
    }
    const bucket = buckets.get(name);
    if (!bucket) return fail(res, 404, 'NoSuchBucket');
    if (key === '' && q.has('uploads')) {
      const open = [...uploads].filter(([, u]) => u.bucket === name).map(([id, u]) => `<Upload><Key>${u.key}</Key><UploadId>${id}</UploadId></Upload>`);
      return xml(res, 200, `<ListMultipartUploadsResult>${open.join('')}</ListMultipartUploadsResult>`);
    }
    if (key === '' && req.method === 'GET') {
      const keys = [...bucket].filter(([k]) => k.startsWith(q.get('prefix') ?? '')).sort(([a], [b]) => (a < b ? -1 : 1));
      const contents = keys.map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`).join('');
      return xml(res, 200, `<ListBucketResult><Name>${name}</Name><KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`);
    }
    const etag = `"${createHash('md5').update(body).digest('hex')}"`;
    const upload = uploads.get(q.get('uploadId') ?? '');
    if (q.has('uploadId') && !upload) return fail(res, 404, 'NoSuchUpload');
    if (req.method === 'POST' && q.has('uploads')) {
      const id = randomBytes(8).toString('hex');
      uploads.set(id, { bucket: name, key, parts: new Map() });
      return xml(res, 200, `<InitiateMultipartUploadResult><Bucket>${name}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (req.method === 'POST' && upload) {
      bucket.set(key, Buffer.concat([...upload.parts].sort(([a], [b]) => a - b).map(([, p]) => p)));
      uploads.delete(q.get('uploadId')!);
      return xml(res, 200, `<CompleteMultipartUploadResult><Bucket>${name}</Bucket><Key>${key}</Key><ETag>x</ETag></CompleteMultipartUploadResult>`);
    }
    if (req.method === 'PUT') {
      if (upload) upload.parts.set(Number(q.get('partNumber')), body);
      else bucket.set(key, body);
      return void res.writeHead(200, { etag }).end();
    }
    if (req.method === 'DELETE') {
      if (upload) uploads.delete(q.get('uploadId')!);
      else bucket.delete(key);
      return void res.writeHead(204).end();
    }
    const found = bucket.get(key);
    if (!found) return fail(res, 404, 'NoSuchKey');
    res.writeHead(200, { 'content-length': found.length, 'content-type': 'application/octet-stream' }).end(found);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    addUser: (id, s) => void users.set(id, s),
    stop: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { resolveAccessKey, type IAccessKeyRecord } from '@/lib/access_keys';

/**
 * Info: (20261203 - Luphia)
 * AWS Signature Version 4 (S3)：驗證 Authorization 標頭與預先簽章網址 (presigned URL)，也可產生預先簽章網址
 * - 區域 (region) 接受用戶端設定的任何值；服務名稱必須為 s3
 * - 反向代理可能改寫 Host 與路徑前綴：依序嘗試 Host / X-Forwarded-Host 與有無 /s3 前綴的路徑
 * - 分段簽章上傳 (STREAMING-AWS4-HMAC-SHA256-PAYLOAD) 的每個區塊簽章由 aws_chunked 解碼時驗證
 * - 也接受舊版 Signature V2 (部分工具的預先簽章網址仍使用)，內容不簽章
 */

export const S3_REGION = process.env.S3_REGION?.trim() || 'us-east-1';
const ALGORITHM = 'AWS4-HMAC-SHA256';
const MAX_SKEW_MS = 15 * 60 * 1000;
export const MAX_PRESIGN_SECONDS = 7 * 24 * 60 * 60;
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export type TSigError = 'InvalidAccessKeyId' | 'SignatureDoesNotMatch' | 'RequestTimeTooSkewed' | 'AccessDenied' | 'AuthorizationHeaderMalformed' | 'InvalidArgument';

export interface ISigningContext {
  // Info: (20261203 - Luphia) 驗證分段簽章上傳的區塊時使用
  signingKey: Buffer;
  amzDate: string;
  scope: string;
  seedSignature: string;
}

export type TSigResult =
  | { ok: true; anonymous: true }
  | { ok: true; anonymous: false; key: IAccessKeyRecord; payloadHash: string; signing: ISigningContext }
  | { ok: false; code: TSigError; message: string };

export const sha256Hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data, 'utf-8').digest();

// Info: (20261203 - Luphia) S3 的 URI 編碼：只保留 A-Z a-z 0-9 - _ . ~ (路徑時保留 /)
export function uriEncode(value: string, keepSlash = false): string {
  let out = '';
  for (const byte of Buffer.from(value, 'utf-8')) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(ch) || (keepSlash && ch === '/')) out += ch;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

const safeDecode = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

// Info: (20261203 - Luphia) 解析查詢字串 (不把 + 當作空白，與 S3 相同)
export function parseQuery(search: string): [string, string][] {
  const raw = search.startsWith('?') ? search.slice(1) : search;
  if (!raw) return [];
  return raw
    .split('&')
    .filter(Boolean)
    .map(part => {
      const eq = part.indexOf('=');
      return eq < 0 ? [safeDecode(part), ''] : [safeDecode(part.slice(0, eq)), safeDecode(part.slice(eq + 1))];
    });
}

const canonicalQueryOf = (pairs: [string, string][]) =>
  pairs
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

export const signingKeyOf = (secret: string, date: string, region: string, service = 's3') =>
  hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), 'aws4_request');

const parseAmzDate = (value: string): number | null => {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
};

const toAmzDate = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

const equalHex = (a: string, b: string) => {
  const x = Buffer.from(a, 'utf-8');
  const y = Buffer.from(b, 'utf-8');
  return x.length === y.length && timingSafeEqual(x, y);
};

const normalizeHeaderValue = (value: string) => value.trim().replace(/\s+/g, ' ');

interface ICredential {
  accessKeyId: string;
  date: string;
  region: string;
  service: string;
}

function parseCredential(value: string): ICredential | null {
  const parts = value.split('/');
  if (parts.length !== 5 || parts[4] !== 'aws4_request') return null;
  return { accessKeyId: parts[0], date: parts[1], region: parts[2], service: parts[3] };
}

/**
 * Info: (20261203 - Luphia)
 * 規範路徑的候選：用戶端看到的路徑可能有 /s3 前綴 (預設) 或沒有 (以 S3_HOST 網域改寫)；
 * 路徑由已解碼的 bucket / key 依 S3 規則重新編碼
 */
export function canonicalPathCandidates(decodedPath: string): string[] {
  const encoded = uriEncode(decodedPath, true);
  return encoded === '/' ? ['/s3/', '/s3', '/'] : [`/s3${encoded}`, encoded];
}

export interface IVerifyInput {
  method: string;
  // Info: (20261203 - Luphia) 用戶端送出的編碼路徑 (不含 /s3 前綴)，Signature V2 使用
  rawPath?: string;
  // Info: (20261203 - Luphia) 已解碼、不含 /s3 前綴的路徑，例如 /123456/docs/a b.txt
  decodedPath: string;
  query: [string, string][];
  headers: Headers;
  now?: number;
}

function hostCandidates(headers: Headers): string[] {
  const hosts = [headers.get('host'), headers.get('x-forwarded-host')?.split(',')[0].trim()].filter((h): h is string => !!h);
  return hosts.filter((v, i, all) => all.indexOf(v) === i);
}

function canonicalHeaders(headers: Headers, signedHeaders: string[], host: string): string | null {
  const lines: string[] = [];
  for (const name of signedHeaders) {
    const value = name === 'host' ? host : headers.get(name);
    if (value === null) return null;
    lines.push(`${name}:${normalizeHeaderValue(value)}\n`);
  }
  return lines.join('');
}

async function verifyWith(
  input: IVerifyInput,
  credential: ICredential,
  amzDate: string,
  signedHeaders: string[],
  signature: string,
  payloadHash: string,
  query: [string, string][]
): Promise<TSigResult> {
  if (credential.service !== 's3') return { ok: false, code: 'AuthorizationHeaderMalformed', message: 'The credential scope service must be s3' };
  if (!amzDate.startsWith(credential.date)) return { ok: false, code: 'AuthorizationHeaderMalformed', message: 'The credential date does not match the request date' };
  const resolved = await resolveAccessKey(credential.accessKeyId);
  if (!resolved) return { ok: false, code: 'InvalidAccessKeyId', message: 'The access key ID does not exist or was revoked' };

  const scope = `${credential.date}/${credential.region}/${credential.service}/aws4_request`;
  const signingKey = signingKeyOf(resolved.secret, credential.date, credential.region, credential.service);
  const canonicalQuery = canonicalQueryOf(query);
  for (const host of hostCandidates(input.headers)) {
    const headerBlock = canonicalHeaders(input.headers, signedHeaders, host);
    if (headerBlock === null) return { ok: false, code: 'AccessDenied', message: 'A signed header is missing' };
    for (const canonicalPath of canonicalPathCandidates(input.decodedPath)) {
      const canonicalRequest = [input.method, canonicalPath, canonicalQuery, headerBlock, signedHeaders.join(';'), payloadHash].join('\n');
      const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
      const expected = createHmac('sha256', signingKey).update(stringToSign, 'utf-8').digest('hex');
      if (equalHex(expected, signature.toLowerCase())) {
        return { ok: true, anonymous: false, key: resolved.record, payloadHash, signing: { signingKey, amzDate, scope, seedSignature: expected } };
      }
    }
  }
  return { ok: false, code: 'SignatureDoesNotMatch', message: 'The request signature we calculated does not match the signature you provided. Check your key and signing method.' };
}

// Info: (20261203 - Luphia) Signature V2 會簽入的子資源
const V2_SUBRESOURCES = [
  'acl', 'cors', 'delete', 'lifecycle', 'location', 'logging', 'notification', 'partNumber', 'policy', 'requestPayment',
  'response-cache-control', 'response-content-disposition', 'response-content-encoding', 'response-content-language',
  'response-content-type', 'response-expires', 'restore', 'tagging', 'torrent', 'uploadId', 'uploads', 'versionId',
  'versioning', 'versions', 'website',
];

async function verifyV2(input: IVerifyInput, accessKeyId: string, signature: string, dateOrExpires: string): Promise<TSigResult> {
  const resolved = await resolveAccessKey(accessKeyId);
  if (!resolved) return { ok: false, code: 'InvalidAccessKeyId', message: 'The access key ID does not exist or was revoked' };
  const amzHeaders: string[] = [];
  input.headers.forEach((value, name) => {
    if (name.toLowerCase().startsWith('x-amz-')) amzHeaders.push(`${name.toLowerCase()}:${normalizeHeaderValue(value)}`);
  });
  amzHeaders.sort();
  const sub = input.query
    .filter(([k]) => V2_SUBRESOURCES.includes(k))
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => (v ? `${k}=${v}` : k))
    .join('&');
  const paths = [...canonicalPathCandidates(input.decodedPath)];
  if (input.rawPath) paths.unshift(`/s3${input.rawPath}`, input.rawPath);
  // Info: (20261203 - Luphia) 部分用戶端對 bucket 層級的請求以 /bucket/ 簽章
  if (/^\/[^/]+$/.test(input.decodedPath)) paths.push(`${input.decodedPath}/`, `/s3${input.decodedPath}/`);
  for (const resource of paths.filter((v, i, all) => all.indexOf(v) === i)) {
    const stringToSign = [
      input.method,
      input.headers.get('content-md5') ?? '',
      input.headers.get('content-type') ?? '',
      dateOrExpires,
      `${amzHeaders.map(h => `${h}\n`).join('')}${resource}${sub ? `?${sub}` : ''}`,
    ].join('\n');
    const expected = createHmac('sha1', resolved.secret).update(stringToSign, 'utf-8').digest('base64');
    if (equalHex(expected, signature)) {
      return { ok: true, anonymous: false, key: resolved.record, payloadHash: 'UNSIGNED-PAYLOAD', signing: { signingKey: Buffer.alloc(0), amzDate: '', scope: '', seedSignature: '' } };
    }
  }
  return { ok: false, code: 'SignatureDoesNotMatch', message: 'The request signature we calculated does not match the signature you provided. Check your key and signing method.' };
}

/**
 * Info: (20261203 - Luphia)
 * 驗證請求：沒有 Authorization 標頭也沒有預先簽章參數時視為匿名 (只能讀取公開、無密碼的房間)
 */
export async function verifyS3Request(input: IVerifyInput): Promise<TSigResult> {
  const now = input.now ?? Date.now();
  const auth = input.headers.get('authorization');
  const queryMap = new Map(input.query);

  if (auth) {
    const v2 = /^AWS ([^:\s]+):(\S+)$/.exec(auth);
    if (v2) {
      const at = Date.parse(input.headers.get('x-amz-date') ?? input.headers.get('date') ?? '');
      if (Number.isNaN(at)) return { ok: false, code: 'AccessDenied', message: 'Missing or invalid Date header' };
      if (Math.abs(now - at) > MAX_SKEW_MS) {
        return { ok: false, code: 'RequestTimeTooSkewed', message: 'The difference between the request time and the server time is too large' };
      }
      return verifyV2(input, v2[1], v2[2], input.headers.get('x-amz-date') ? '' : (input.headers.get('date') as string));
    }
    if (!auth.startsWith(`${ALGORITHM} `)) {
      return { ok: false, code: 'InvalidArgument', message: 'Unsupported authorization type; use AWS Signature Version 4' };
    }
    const fields = new Map<string, string>();
    for (const part of auth.slice(ALGORITHM.length + 1).split(',')) {
      const eq = part.indexOf('=');
      if (eq > 0) fields.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
    const credential = parseCredential(fields.get('Credential') ?? '');
    const signedHeaders = (fields.get('SignedHeaders') ?? '').split(';').filter(Boolean);
    const signature = fields.get('Signature') ?? '';
    if (!credential || !signedHeaders.includes('host') || !/^[0-9a-f]{64}$/i.test(signature)) {
      return { ok: false, code: 'AuthorizationHeaderMalformed', message: 'The authorization header is malformed' };
    }
    const amzDate = input.headers.get('x-amz-date') ?? '';
    const at = parseAmzDate(amzDate);
    if (at === null) return { ok: false, code: 'AccessDenied', message: 'Missing or invalid x-amz-date header' };
    if (Math.abs(now - at) > MAX_SKEW_MS) {
      return { ok: false, code: 'RequestTimeTooSkewed', message: 'The difference between the request time and the server time is too large' };
    }
    const payloadHash = input.headers.get('x-amz-content-sha256');
    if (!payloadHash) return { ok: false, code: 'InvalidArgument', message: 'Missing x-amz-content-sha256 header' };
    return verifyWith(input, credential, amzDate, signedHeaders, signature, payloadHash, input.query);
  }

  if (queryMap.has('X-Amz-Signature')) {
    if (queryMap.get('X-Amz-Algorithm') !== ALGORITHM) return { ok: false, code: 'InvalidArgument', message: 'Only AWS4-HMAC-SHA256 is supported' };
    const credential = parseCredential(queryMap.get('X-Amz-Credential') ?? '');
    const amzDate = queryMap.get('X-Amz-Date') ?? '';
    const at = parseAmzDate(amzDate);
    const expires = Number(queryMap.get('X-Amz-Expires'));
    const signedHeaders = (queryMap.get('X-Amz-SignedHeaders') ?? '').split(';').filter(Boolean);
    const signature = queryMap.get('X-Amz-Signature') ?? '';
    if (!credential || at === null || !Number.isInteger(expires) || expires < 1 || expires > MAX_PRESIGN_SECONDS || !signedHeaders.includes('host')) {
      return { ok: false, code: 'AuthorizationHeaderMalformed', message: 'The presigned URL is malformed' };
    }
    if (now > at + expires * 1000) return { ok: false, code: 'AccessDenied', message: 'Request has expired' };
    if (at - now > MAX_SKEW_MS) return { ok: false, code: 'AccessDenied', message: 'Request is not valid yet' };
    const query = input.query.filter(([k]) => k !== 'X-Amz-Signature');
    return verifyWith(input, credential, amzDate, signedHeaders, signature, 'UNSIGNED-PAYLOAD', query);
  }

  if (queryMap.has('AWSAccessKeyId') && queryMap.has('Signature')) {
    const expires = Number(queryMap.get('Expires'));
    if (!Number.isInteger(expires)) return { ok: false, code: 'AuthorizationHeaderMalformed', message: 'The presigned URL is malformed' };
    if (now > expires * 1000) return { ok: false, code: 'AccessDenied', message: 'Request has expired' };
    if (expires * 1000 - now > MAX_PRESIGN_SECONDS * 1000) return { ok: false, code: 'AccessDenied', message: 'The presigned URL expires too far in the future' };
    return verifyV2(input, queryMap.get('AWSAccessKeyId') as string, queryMap.get('Signature') as string, String(expires));
  }

  return { ok: true, anonymous: true };
}

// Info: (20261203 - Luphia) 分段簽章上傳每個區塊的簽章
export function chunkSignature(signing: ISigningContext, previousSignature: string, chunk: Uint8Array): string {
  const stringToSign = ['AWS4-HMAC-SHA256-PAYLOAD', signing.amzDate, signing.scope, previousSignature, EMPTY_SHA256, sha256Hex(chunk)].join('\n');
  return createHmac('sha256', signing.signingKey).update(stringToSign, 'utf-8').digest('hex');
}

/**
 * Info: (20261203 - Luphia)
 * 產生預先簽章網址 (MCP 的 get_file_url 使用)
 * @param endpoint - S3 端點，例如 https://drophere.io/s3
 * @param objectPath - 已解碼的 /bucket/key
 */
export function presignUrl(options: {
  method: 'GET' | 'PUT';
  endpoint: string;
  objectPath: string;
  accessKeyId: string;
  secret: string;
  expiresIn: number;
  extraQuery?: [string, string][];
  now?: number;
}): string {
  const now = options.now ?? Date.now();
  const amzDate = toAmzDate(now);
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${S3_REGION}/s3/aws4_request`;
  const url = new URL(options.endpoint);
  const basePath = url.pathname.replace(/\/+$/, '');
  const canonicalPath = `${uriEncode(basePath, true)}${uriEncode(options.objectPath, true)}`;
  const query: [string, string][] = [
    ...(options.extraQuery ?? []),
    ['X-Amz-Algorithm', ALGORITHM],
    ['X-Amz-Credential', `${options.accessKeyId}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(Math.min(Math.max(1, Math.floor(options.expiresIn)), MAX_PRESIGN_SECONDS))],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  const canonicalQuery = canonicalQueryOf(query);
  const canonicalRequest = [options.method, canonicalPath, canonicalQuery, `host:${url.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = createHmac('sha256', signingKeyOf(options.secret, date, S3_REGION)).update(stringToSign, 'utf-8').digest('hex');
  return `${url.protocol}//${url.host}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

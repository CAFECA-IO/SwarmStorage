import { randomBytes } from 'crypto';
import { clientIdFrom, isServiceRoomId, isValidRoomId } from '@/lib/room_access';
import { listRooms } from '@/lib/room_store';
import { createServiceRoom, deleteServiceRoom, listServiceRooms } from '@/lib/service_rooms';
import { isAccountMember } from '@/lib/accounts';
import { countedStream, recordTraffic } from '@/lib/traffic';
import {
  checkWrite,
  commitShards,
  copyObject,
  deleteObject,
  headObject,
  listObjects,
  objectInfoOf,
  openRoom,
  putObject,
  readDenied,
  readObjectStream,
  type IObjectError,
  type IObjectInfo,
  type IPutOptions,
  type IRoomContext,
  ShardWriter,
} from '@/lib/room_objects';
import { S3_REGION, parseQuery, uriEncode, verifyS3Request } from '@/lib/s3_sigv4';
import { S3BodyError, isChunkedPayload, s3BodyIterable } from '@/lib/s3_body';
import { MAX_PART_NUMBER, MAX_PART_SIZE, type IPartInfo, createUpload, getUpload, listParts, listUploads, partsIterable, removeUpload, writePart } from '@/lib/s3_multipart';

/**
 * Info: (20261203 - Luphia)
 * S3 相容介面 (路徑式定址)：端點 /s3，bucket = 房號 (6 位數字)，key = 房間內的檔案路徑
 * - 驗證：AWS Signature V4 (標頭或預先簽章網址)，存取金鑰在網站的 API keys 頁面建立；未簽章視為匿名 (唯讀公開房間)
 * - 房間密碼：x-room-password 標頭 (或同名查詢參數)；房主的金鑰不需要密碼
 * - 支援：ListBuckets、HeadBucket、GetBucketLocation、ListObjects (V1/V2)、GetObject (Range、條件)、HeadObject、
 *   PutObject、CopyObject、DeleteObject、DeleteObjects、分段上傳 (Create / UploadPart / Complete / Abort / ListParts / ListMultipartUploads)
 * - 不支援：建立 / 刪除 6 位數房間 (在網站或 MCP 建立，到期自動刪除)、版本、ACL 寫入、標籤寫入
 * Info: (20261208 - Luphia) 服務房間 (16 字元 hex)：CreateBucket / DeleteBucket (需空房間)，只限 CAFECA 帳戶的金鑰
 */

const XMLNS = 'http://s3.amazonaws.com/doc/2006-03-01/';
const MAX_SINGLE_PUT = 5 * 1024 * 1024 * 1024;
const MAX_LIST_KEYS = 1000;
const KEEPALIVE_MS = 10 * 1000;

type TS3Code =
  | 'AccessDenied'
  | 'AuthorizationHeaderMalformed'
  | 'BadDigest'
  | 'BucketAlreadyExists'
  | 'BucketAlreadyOwnedByYou'
  | 'BucketNotEmpty'
  | 'EntityTooLarge'
  | 'IncompleteBody'
  | 'InternalError'
  | 'InvalidAccessKeyId'
  | 'InvalidArgument'
  | 'InvalidBucketName'
  | 'InvalidPart'
  | 'InvalidPartOrder'
  | 'InvalidRange'
  | 'InvalidRequest'
  | 'MalformedXML'
  | 'MethodNotAllowed'
  | 'MissingContentLength'
  | 'NoSuchBucket'
  | 'NoSuchKey'
  | 'NoSuchUpload'
  | 'NoSuchBucketPolicy'
  | 'NoSuchCORSConfiguration'
  | 'NoSuchLifecycleConfiguration'
  | 'NoSuchTagSet'
  | 'NotImplemented'
  | 'PreconditionFailed'
  | 'QuotaExceeded'
  | 'RequestTimeTooSkewed'
  | 'SignatureDoesNotMatch'
  | 'SlowDown'
  | 'TooManyBuckets'
  | 'XAmzContentSHA256Mismatch';

const STATUS: Record<TS3Code, number> = {
  AccessDenied: 403,
  AuthorizationHeaderMalformed: 400,
  BadDigest: 400,
  BucketAlreadyExists: 409,
  BucketAlreadyOwnedByYou: 409,
  BucketNotEmpty: 409,
  EntityTooLarge: 400,
  IncompleteBody: 400,
  InternalError: 500,
  InvalidAccessKeyId: 403,
  InvalidArgument: 400,
  InvalidBucketName: 400,
  InvalidPart: 400,
  InvalidPartOrder: 400,
  InvalidRange: 416,
  InvalidRequest: 400,
  MalformedXML: 400,
  MethodNotAllowed: 405,
  MissingContentLength: 411,
  NoSuchBucket: 404,
  NoSuchKey: 404,
  NoSuchUpload: 404,
  NoSuchBucketPolicy: 404,
  NoSuchCORSConfiguration: 404,
  NoSuchLifecycleConfiguration: 404,
  NoSuchTagSet: 404,
  NotImplemented: 501,
  PreconditionFailed: 412,
  QuotaExceeded: 403,
  RequestTimeTooSkewed: 403,
  SignatureDoesNotMatch: 403,
  SlowDown: 503,
  TooManyBuckets: 400,
  XAmzContentSHA256Mismatch: 400,
};

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, PUT, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': 'ETag, Content-Length, Content-Range, Content-Type, Last-Modified, x-amz-request-id, x-amz-meta-*',
  'Access-Control-Max-Age': '3600',
};

export const escapeXml = (value: string) =>
  value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch] as string);

const unescapeXml = (value: string) =>
  value.replace(/&(amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/g, (_, name: string, dec?: string, hex?: string) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[name]
  );

const isoDate = (ms: number) => new Date(ms || 0).toISOString();
const httpDate = (ms: number) => new Date(ms || 0).toUTCString();
const quoted = (etag: string) => `"${etag}"`;

interface IReq {
  method: string;
  rawPath: string;
  bucket: string;
  key: string;
  decodedPath: string;
  query: Map<string, string>;
  headers: Headers;
  requestId: string;
  resource: string;
}

function baseHeaders(req: IReq, extra: Record<string, string> = {}): Headers {
  const headers = new Headers({ ...CORS_HEADERS, 'x-amz-request-id': req.requestId, Server: 'DropHere-S3', ...extra });
  return headers;
}

function xmlResponse(req: IReq, body: string, status = 200, extra: Record<string, string> = {}): Response {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${body}`;
  // Info: (20261208 - Luphia) XML 回應也帶 Content-Length (HEAD 不送內容，長度為 0)
  const length = req.method === 'HEAD' ? 0 : Buffer.byteLength(xml, 'utf-8');
  const headers = baseHeaders(req, { 'Content-Type': 'application/xml', 'Content-Length': String(length), ...extra });
  return new Response(req.method === 'HEAD' ? null : xml, { status, headers });
}

const errorXml = (req: IReq, code: TS3Code, message: string) =>
  `<Error><Code>${code}</Code><Message>${escapeXml(message)}</Message><Resource>${escapeXml(req.resource)}</Resource><RequestId>${req.requestId}</RequestId></Error>`;

function s3Error(req: IReq, code: TS3Code, message: string): Response {
  return xmlResponse(req, errorXml(req, code, message), STATUS[code]);
}

const fromObjectError = (req: IReq, err: IObjectError) => s3Error(req, err.code, err.message);

function emptyResponse(req: IReq, status: number, extra: Record<string, string> = {}): Response {
  // Info: (20261208 - Luphia) 沒有內容的回應明確帶 Content-Length: 0 (HEAD 物件時由 extra 提供物件大小；204 / 304 不可帶)
  const length: Record<string, string> = status === 204 || status === 304 ? {} : { 'Content-Length': '0' };
  return new Response(null, { status, headers: baseHeaders(req, { ...length, ...extra }) });
}

/**
 * Info: (20261203 - Luphia)
 * 由請求網址取出 bucket 與 key (保留結尾的 /，不經 Next.js 的路徑參數以免遺失空白段)
 */
function parseRequest(request: Request): IReq {
  const url = new URL(request.url);
  let rawPath = url.pathname;
  // Info: (20261203 - Luphia) 對外路徑 /s3/... 改寫到 /api/s3/... (S3_HOST 網域則為根路徑)
  for (const prefix of ['/api/s3', '/s3']) {
    if (rawPath === prefix || rawPath.startsWith(`${prefix}/`)) {
      rawPath = rawPath.slice(prefix.length);
      break;
    }
  }
  if (!rawPath.startsWith('/')) rawPath = `/${rawPath}`;
  const decode = (v: string) => {
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  };
  const decodedPath = decode(rawPath);
  const rest = decodedPath.slice(1);
  const slash = rest.indexOf('/');
  const bucket = slash < 0 ? rest : rest.slice(0, slash);
  const key = slash < 0 ? '' : rest.slice(slash + 1);
  const query = parseQuery(url.search);
  return {
    method: request.method.toUpperCase(),
    rawPath,
    bucket,
    key,
    decodedPath,
    query: new Map(query),
    headers: request.headers,
    requestId: randomBytes(8).toString('hex').toUpperCase(),
    resource: decodedPath,
  };
}

// Info: (20261203 - Luphia) x-amz-meta-* 與可保存的 HTTP 標頭
const SAVED_HEADERS = ['cache-control', 'content-disposition', 'content-encoding', 'content-language', 'expires'];

function putOptionsFrom(headers: Headers): IPutOptions {
  const metadata: Record<string, string> = {};
  const saved: Record<string, string> = {};
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('x-amz-meta-') && Object.keys(metadata).length < 50) metadata[lower.slice(11)] = value.slice(0, 1024);
    if (SAVED_HEADERS.includes(lower)) {
      // Info: (20261203 - Luphia) aws-chunked 是傳輸用的編碼，不保存
      const cleaned = lower === 'content-encoding' ? value.split(',').map(v => v.trim()).filter(v => v && v !== 'aws-chunked').join(', ') : value;
      if (cleaned) saved[lower] = cleaned.slice(0, 1024);
    }
  });
  return { contentType: headers.get('content-type'), metadata, headers: saved };
}

function objectHeaders(info: IObjectInfo): Record<string, string> {
  const headers: Record<string, string> = {
    ETag: quoted(info.etag),
    'Last-Modified': httpDate(info.lastModified),
    'Content-Type': info.contentType,
    'Accept-Ranges': 'bytes',
  };
  for (const [name, value] of Object.entries(info.headers)) headers[name] = value;
  for (const [name, value] of Object.entries(info.metadata)) headers[`x-amz-meta-${name}`] = value;
  return headers;
}

// Info: (20261203 - Luphia) 條件請求 (If-Match / If-None-Match / If-Modified-Since / If-Unmodified-Since)
function preconditions(req: IReq, info: IObjectInfo): Response | null {
  const strip = (v: string) => v.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
  const ifMatch = req.headers.get('if-match');
  const ifNoneMatch = req.headers.get('if-none-match');
  const ifModified = Date.parse(req.headers.get('if-modified-since') ?? '');
  const ifUnmodified = Date.parse(req.headers.get('if-unmodified-since') ?? '');
  const modifiedSec = Math.floor(info.lastModified / 1000) * 1000;
  if (ifMatch && !ifMatch.split(',').some(v => strip(v) === '*' || strip(v) === info.etag)) return s3Error(req, 'PreconditionFailed', 'At least one of the pre-conditions you specified did not hold');
  if (!ifMatch && !Number.isNaN(ifUnmodified) && modifiedSec > ifUnmodified) return s3Error(req, 'PreconditionFailed', 'At least one of the pre-conditions you specified did not hold');
  if (ifNoneMatch && ifNoneMatch.split(',').some(v => strip(v) === '*' || strip(v) === info.etag)) {
    return emptyResponse(req, 304, { ETag: quoted(info.etag), 'Last-Modified': httpDate(info.lastModified) });
  }
  if (!ifNoneMatch && !Number.isNaN(ifModified) && modifiedSec <= ifModified) {
    return emptyResponse(req, 304, { ETag: quoted(info.etag), 'Last-Modified': httpDate(info.lastModified) });
  }
  return null;
}

function parseRange(header: string | null, size: number): { start: number; end: number } | 'invalid' | null {
  if (!header || size === 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || end < start) return 'invalid';
  return { start, end };
}

// ---------------------------------------------------------------- Service / Bucket

async function listBuckets(req: IReq, memberHash: string | null): Promise<Response> {
  const rooms = memberHash ? (await listRooms(memberHash, [])).filter(r => r.isOwner).map(r => ({ id: r.roomNumber, createdAt: r.createdAt })) : [];
  // Info: (20261208 - Luphia) 自己的服務房間也列出 (授權讀取的房間不列，與 S3 只列自己的 bucket 相同)
  const service = memberHash ? (await listServiceRooms(memberHash)).owned.map(r => ({ id: r.id, createdAt: r.createdAt })) : [];
  const buckets = [...rooms, ...service]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map(r => `<Bucket><Name>${r.id}</Name><CreationDate>${isoDate(r.createdAt ?? 0)}</CreationDate><BucketRegion>${S3_REGION}</BucketRegion></Bucket>`)
    .join('');
  const owner = memberHash ? memberHash.slice(0, 32) : 'anonymous';
  return xmlResponse(req, `<ListAllMyBucketsResult xmlns="${XMLNS}"><Owner><ID>${owner}</ID><DisplayName>${owner}</DisplayName></Owner><Buckets>${buckets}</Buckets></ListAllMyBucketsResult>`);
}

const byteCompare = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf-8'), Buffer.from(b, 'utf-8'));

async function listObjectsResponse(req: IReq, ctx: IRoomContext): Promise<Response> {
  const v2 = req.query.get('list-type') === '2';
  const prefix = req.query.get('prefix') ?? '';
  const delimiter = req.query.get('delimiter') ?? '';
  const encodeUrl = req.query.get('encoding-type') === 'url';
  const maxKeysRaw = req.query.get('max-keys');
  const maxKeys = maxKeysRaw === undefined ? MAX_LIST_KEYS : Math.min(MAX_LIST_KEYS, Math.max(0, Number(maxKeysRaw) || 0));
  let marker = '';
  if (v2) {
    const token = req.query.get('continuation-token');
    if (token) {
      try {
        marker = Buffer.from(token, 'base64url').toString('utf-8');
      } catch {
        return s3Error(req, 'InvalidArgument', 'The continuation token provided is incorrect');
      }
    } else marker = req.query.get('start-after') ?? '';
  } else marker = req.query.get('marker') ?? '';

  const files = (await listObjects(ctx)).sort((a, b) => byteCompare(a.filename, b.filename));
  const contents: IObjectInfo[] = [];
  const prefixes: string[] = [];
  let truncated = false;
  let lastEmitted = '';
  for (const file of files) {
    const key = file.filename;
    if (!key.startsWith(prefix)) continue;
    if (marker && (byteCompare(key, marker) <= 0 || (delimiter && marker.endsWith(delimiter) && key.startsWith(marker)))) continue;
    let common: string | null = null;
    if (delimiter) {
      const index = key.indexOf(delimiter, prefix.length);
      if (index >= 0) common = key.slice(0, index + delimiter.length);
    }
    if (common && prefixes[prefixes.length - 1] === common) continue;
    if (contents.length + prefixes.length >= maxKeys) {
      truncated = true;
      break;
    }
    if (common) {
      prefixes.push(common);
      lastEmitted = common;
    } else {
      contents.push(objectInfoOf(file));
      lastEmitted = key;
    }
  }

  const enc = (v: string) => escapeXml(encodeUrl ? uriEncode(v, true) : v);
  const owner = req.query.get('fetch-owner') === 'true' || !v2;
  const items = contents
    .map(
      o =>
        `<Contents><Key>${enc(o.key)}</Key><LastModified>${isoDate(o.lastModified)}</LastModified><ETag>${escapeXml(quoted(o.etag))}</ETag><Size>${o.size}</Size>${owner ? '<Owner><ID>drophere</ID><DisplayName>drophere</DisplayName></Owner>' : ''}<StorageClass>STANDARD</StorageClass></Contents>`
    )
    .join('');
  const commons = prefixes.map(p => `<CommonPrefixes><Prefix>${enc(p)}</Prefix></CommonPrefixes>`).join('');
  const head = [
    `<Name>${ctx.roomId}</Name>`,
    `<Prefix>${enc(prefix)}</Prefix>`,
    delimiter ? `<Delimiter>${enc(delimiter)}</Delimiter>` : '',
    `<MaxKeys>${maxKeys}</MaxKeys>`,
    encodeUrl ? '<EncodingType>url</EncodingType>' : '',
    `<IsTruncated>${truncated}</IsTruncated>`,
  ];
  if (v2) {
    head.push(`<KeyCount>${contents.length + prefixes.length}</KeyCount>`);
    if (req.query.get('continuation-token')) head.push(`<ContinuationToken>${escapeXml(req.query.get('continuation-token') as string)}</ContinuationToken>`);
    if (req.query.get('start-after')) head.push(`<StartAfter>${enc(req.query.get('start-after') as string)}</StartAfter>`);
    if (truncated) head.push(`<NextContinuationToken>${Buffer.from(lastEmitted, 'utf-8').toString('base64url')}</NextContinuationToken>`);
    return xmlResponse(req, `<ListBucketResult xmlns="${XMLNS}">${head.join('')}${items}${commons}</ListBucketResult>`);
  }
  head.push(`<Marker>${enc(marker)}</Marker>`);
  if (truncated) head.push(`<NextMarker>${enc(lastEmitted)}</NextMarker>`);
  return xmlResponse(req, `<ListBucketResult xmlns="${XMLNS}">${head.join('')}${items}${commons}</ListBucketResult>`);
}

async function deleteObjectsResponse(req: IReq, ctx: IRoomContext, body: string): Promise<Response> {
  const objects = [...body.matchAll(/<Object>([\s\S]*?)<\/Object>/g)].map(m => /<Key>([\s\S]*?)<\/Key>/.exec(m[1])?.[1]);
  if (objects.length === 0 || objects.length > 1000 || objects.some(k => k === undefined)) return s3Error(req, 'MalformedXML', 'The XML you provided was not well-formed');
  const quiet = /<Quiet>\s*true\s*<\/Quiet>/i.test(body);
  const results: string[] = [];
  for (const raw of objects) {
    const key = unescapeXml(raw as string);
    const result = await deleteObject(ctx, key);
    if (result.ok) {
      if (!quiet) results.push(`<Deleted><Key>${escapeXml(key)}</Key></Deleted>`);
    } else {
      results.push(`<Error><Key>${escapeXml(key)}</Key><Code>${result.code}</Code><Message>${escapeXml(result.message)}</Message></Error>`);
    }
  }
  return xmlResponse(req, `<DeleteResult xmlns="${XMLNS}">${results.join('')}</DeleteResult>`);
}

async function listUploadsResponse(req: IReq, ctx: IRoomContext): Promise<Response> {
  const prefix = req.query.get('prefix') ?? '';
  const uploads = (await listUploads(ctx.roomId)).filter(u => u.key.startsWith(prefix) && (ctx.isOwner || u.memberHash === ctx.memberHash)).slice(0, MAX_LIST_KEYS);
  const items = uploads
    .map(u => `<Upload><Key>${escapeXml(u.key)}</Key><UploadId>${u.uploadId}</UploadId><StorageClass>STANDARD</StorageClass><Initiated>${isoDate(u.initiated)}</Initiated></Upload>`)
    .join('');
  return xmlResponse(
    req,
    `<ListMultipartUploadsResult xmlns="${XMLNS}"><Bucket>${ctx.roomId}</Bucket><KeyMarker></KeyMarker><UploadIdMarker></UploadIdMarker><Prefix>${escapeXml(prefix)}</Prefix><MaxUploads>${MAX_LIST_KEYS}</MaxUploads><IsTruncated>false</IsTruncated>${items}</ListMultipartUploadsResult>`
  );
}

// ---------------------------------------------------------------- Object

async function getObjectResponse(req: IReq, ctx: IRoomContext): Promise<Response> {
  const head = await headObject(ctx, req.key);
  if (!head.ok) return fromObjectError(req, head);
  const info = objectInfoOf(head.meta);
  const denied = readDenied(ctx, head.meta);
  if (denied) return s3Error(req, 'AccessDenied', denied);
  const conditional = preconditions(req, info);
  if (conditional) return conditional;

  const extra = objectHeaders(info);
  // Info: (20261203 - Luphia) 預先簽章網址常用的 response-* 覆寫
  const overrides: [string, string][] = [
    ['response-content-type', 'Content-Type'],
    ['response-content-disposition', 'Content-Disposition'],
    ['response-content-language', 'Content-Language'],
    ['response-expires', 'Expires'],
    ['response-cache-control', 'Cache-Control'],
    ['response-content-encoding', 'Content-Encoding'],
  ];
  for (const [param, header] of overrides) {
    const value = req.query.get(param);
    if (value) extra[header] = value;
  }

  const range = parseRange(req.headers.get('range'), info.size);
  if (range === 'invalid') {
    return xmlResponse(req, errorXml(req, 'InvalidRange', 'The requested range is not satisfiable'), 416, { 'Content-Range': `bytes */${info.size}` });
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : info.size - 1;
  extra['Content-Length'] = String(Math.max(0, end - start + 1));
  if (range) extra['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
  const status = range ? 206 : 200;
  if (req.method === 'HEAD') return emptyResponse(req, status, extra);
  const body = countedStream(readObjectStream(head.meta, start, end), bytes =>
    recordTraffic({ memberHash: ctx.memberHash, roomId: ctx.roomId, ownerHash: ctx.config.ownerHash ?? null, down: bytes })
  );
  return new Response(body, { status, headers: baseHeaders(req, extra) });
}

function declaredLength(req: IReq, chunked: boolean): number | null {
  const raw = chunked ? req.headers.get('x-amz-decoded-content-length') : req.headers.get('content-length');
  if (raw === null || !/^\d+$/.test(raw.trim())) return null;
  return Number(raw);
}

function bodyFor(request: Request, req: IReq, payloadHash: string, signing: Parameters<typeof s3BodyIterable>[2]['signing']) {
  const chunked = isChunkedPayload(payloadHash, req.headers.get('content-encoding'));
  return { chunked, iterable: s3BodyIterable(request.body, chunked, { payloadHash, signing }) };
}

function bodyErrorResponse(req: IReq, err: unknown): Response {
  if (err instanceof S3BodyError) {
    if (err.code === 'SignatureDoesNotMatch') return s3Error(req, err.message.includes('x-amz-content-sha256') ? 'XAmzContentSHA256Mismatch' : 'SignatureDoesNotMatch', err.message);
    return s3Error(req, err.code, err.message);
  }
  const message = err instanceof Error ? err.message : 'Upload failed';
  if (/declared length|ended early/.test(message)) return s3Error(req, 'IncompleteBody', message);
  console.error('[S3] Write failed:', message);
  return s3Error(req, 'InternalError', 'We encountered an internal error. Please try again.');
}

const contentMd5Hex = (headers: Headers): string | null | 'invalid' => {
  const value = headers.get('content-md5');
  if (!value) return null;
  const buf = Buffer.from(value, 'base64');
  return buf.length === 16 ? buf.toString('hex') : 'invalid';
};

async function putObjectResponse(request: Request, req: IReq, ctx: IRoomContext, payloadHash: string, signing: Parameters<typeof s3BodyIterable>[2]['signing']): Promise<Response> {
  // Info: (20261203 - Luphia) 資料夾標記 (key 以 / 結尾的空物件)：房間的資料夾由檔案路徑決定，直接回應成功
  if (req.key.endsWith('/')) {
    if (!ctx.memberHash) return s3Error(req, 'AccessDenied', 'Sign requests with an access key to upload or change files');
    return emptyResponse(req, 200, { ETag: quoted('d41d8cd98f00b204e9800998ecf8427e') });
  }
  const { chunked, iterable } = bodyFor(request, req, payloadHash, signing);
  const size = declaredLength(req, chunked);
  if (size === null) return s3Error(req, 'MissingContentLength', 'You must provide the Content-Length HTTP header');
  if (size > MAX_SINGLE_PUT) return s3Error(req, 'EntityTooLarge', 'Use a multipart upload for objects larger than 5 GB');
  const md5 = contentMd5Hex(req.headers);
  if (md5 === 'invalid') return s3Error(req, 'InvalidArgument', 'The Content-MD5 you specified is not valid');
  const options = putOptionsFrom(req.headers);
  options.beforeCommit = actual => (md5 && md5 !== actual ? { ok: false, code: 'BadDigest', message: 'The Content-MD5 you specified did not match what we received' } : null);
  try {
    const result = await putObject(ctx, req.key, size, iterable, options);
    if (!result.ok) return fromObjectError(req, result);
    recordTraffic({ memberHash: ctx.memberHash, roomId: ctx.roomId, ownerHash: ctx.config.ownerHash ?? null, up: size });
    return emptyResponse(req, 200, { ETag: quoted(objectInfoOf(result.meta).etag) });
  } catch (err) {
    return bodyErrorResponse(req, err);
  }
}

async function copyObjectResponse(req: IReq, ctx: IRoomContext, memberHash: string | null, uploaderName: string | null): Promise<Response> {
  let source = req.headers.get('x-amz-copy-source') as string;
  try {
    source = decodeURIComponent(source);
  } catch {
    return s3Error(req, 'InvalidArgument', 'Invalid copy source');
  }
  source = source.replace(/^\/+/, '').split('?')[0];
  const slash = source.indexOf('/');
  if (slash <= 0) return s3Error(req, 'InvalidArgument', 'Copy source must be bucket/key');
  const sourceBucket = source.slice(0, slash);
  const sourceKey = source.slice(slash + 1);
  let sourceCtx: IRoomContext = ctx;
  if (sourceBucket !== ctx.roomId) {
    if (!isValidRoomId(sourceBucket) && !isServiceRoomId(sourceBucket)) return s3Error(req, 'NoSuchBucket', 'The specified source room does not exist');
    const opened = await openRoom(sourceBucket, memberHash, req.headers.get('x-amz-copy-source-room-password'), uploaderName, clientIdFrom(req.headers));
    if (!opened.ok) return fromObjectError(req, opened);
    sourceCtx = opened.ctx;
  }
  const replace = req.headers.get('x-amz-metadata-directive')?.toUpperCase() === 'REPLACE' ? putOptionsFrom(req.headers) : null;
  if (sourceCtx === ctx && sourceKey === req.key && !replace) {
    return s3Error(req, 'InvalidRequest', 'This copy request is illegal because it is trying to copy an object to itself without changing the object\'s metadata');
  }
  const result = await copyObject(sourceCtx, sourceKey, ctx, req.key, replace);
  if (!result.ok) return fromObjectError(req, result);
  const info = objectInfoOf(result.meta);
  return xmlResponse(req, `<CopyObjectResult xmlns="${XMLNS}"><LastModified>${isoDate(info.lastModified)}</LastModified><ETag>${escapeXml(quoted(info.etag))}</ETag></CopyObjectResult>`);
}

// ---------------------------------------------------------------- Multipart

async function createMultipartResponse(req: IReq, ctx: IRoomContext): Promise<Response> {
  const check = await checkWrite(ctx, req.key, 0);
  if (!check.ok) return fromObjectError(req, check);
  const options = putOptionsFrom(req.headers);
  const upload = await createUpload({
    roomId: ctx.roomId,
    key: req.key,
    memberHash: ctx.memberHash as string,
    contentType: options.contentType ?? null,
    metadata: options.metadata ?? {},
    headers: options.headers ?? {},
  });
  return xmlResponse(
    req,
    `<InitiateMultipartUploadResult xmlns="${XMLNS}"><Bucket>${ctx.roomId}</Bucket><Key>${escapeXml(req.key)}</Key><UploadId>${upload.uploadId}</UploadId></InitiateMultipartUploadResult>`
  );
}

async function loadUpload(req: IReq, ctx: IRoomContext) {
  const upload = await getUpload(req.query.get('uploadId') ?? '');
  if (!upload || upload.roomId !== ctx.roomId || upload.key !== req.key) return null;
  if (upload.memberHash !== ctx.memberHash && !ctx.isOwner) return null;
  return upload;
}

async function uploadPartResponse(request: Request, req: IReq, ctx: IRoomContext, payloadHash: string, signing: Parameters<typeof s3BodyIterable>[2]['signing']): Promise<Response> {
  const upload = await loadUpload(req, ctx);
  if (!upload) return s3Error(req, 'NoSuchUpload', 'The specified multipart upload does not exist');
  if (req.headers.get('x-amz-copy-source')) return s3Error(req, 'NotImplemented', 'UploadPartCopy is not supported');
  const partNumber = Number(req.query.get('partNumber'));
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PART_NUMBER) return s3Error(req, 'InvalidArgument', 'Part number must be an integer between 1 and 10000');
  const { chunked, iterable } = bodyFor(request, req, payloadHash, signing);
  const size = declaredLength(req, chunked);
  if (size === null) return s3Error(req, 'MissingContentLength', 'You must provide the Content-Length HTTP header');
  if (size > MAX_PART_SIZE) return s3Error(req, 'EntityTooLarge', 'A part can be at most 5 GB');
  const md5 = contentMd5Hex(req.headers);
  if (md5 === 'invalid') return s3Error(req, 'InvalidArgument', 'The Content-MD5 you specified is not valid');
  try {
    const part = await writePart(upload.uploadId, partNumber, iterable, size);
    if (part.size !== size) return s3Error(req, 'IncompleteBody', 'The request body is shorter than its declared length');
    if (md5 && md5 !== part.etag) return s3Error(req, 'BadDigest', 'The Content-MD5 you specified did not match what we received');
    recordTraffic({ memberHash: ctx.memberHash, roomId: ctx.roomId, ownerHash: ctx.config.ownerHash ?? null, up: part.size });
    return emptyResponse(req, 200, { ETag: quoted(part.etag) });
  } catch (err) {
    return bodyErrorResponse(req, err);
  }
}

async function listPartsResponse(req: IReq, ctx: IRoomContext): Promise<Response> {
  const upload = await loadUpload(req, ctx);
  if (!upload) return s3Error(req, 'NoSuchUpload', 'The specified multipart upload does not exist');
  const marker = Number(req.query.get('part-number-marker') ?? 0) || 0;
  const maxParts = Math.min(1000, Math.max(1, Number(req.query.get('max-parts') ?? 1000) || 1000));
  const all = (await listParts(upload.uploadId)).filter(p => p.partNumber > marker);
  const parts = all.slice(0, maxParts);
  const truncated = all.length > parts.length;
  const items = parts
    .map(p => `<Part><PartNumber>${p.partNumber}</PartNumber><LastModified>${isoDate(p.lastModified)}</LastModified><ETag>${escapeXml(quoted(p.etag))}</ETag><Size>${p.size}</Size></Part>`)
    .join('');
  return xmlResponse(
    req,
    `<ListPartsResult xmlns="${XMLNS}"><Bucket>${ctx.roomId}</Bucket><Key>${escapeXml(req.key)}</Key><UploadId>${upload.uploadId}</UploadId><PartNumberMarker>${marker}</PartNumberMarker>${truncated ? `<NextPartNumberMarker>${parts[parts.length - 1].partNumber}</NextPartNumberMarker>` : ''}<MaxParts>${maxParts}</MaxParts><IsTruncated>${truncated}</IsTruncated><StorageClass>STANDARD</StorageClass>${items}</ListPartsResult>`
  );
}

async function abortMultipartResponse(req: IReq, ctx: IRoomContext): Promise<Response> {
  const upload = await loadUpload(req, ctx);
  if (!upload) return s3Error(req, 'NoSuchUpload', 'The specified multipart upload does not exist');
  await removeUpload(upload.uploadId);
  return emptyResponse(req, 204);
}

/**
 * Info: (20261203 - Luphia)
 * 完成分段上傳：檢查分段後立即回應 200，切分片期間每 10 秒送出空白保持連線 (與 S3 相同)，
 * 最後送出結果；失敗時在同一個 200 回應中送出 <Error>
 */
async function completeMultipartResponse(req: IReq, ctx: IRoomContext, body: string): Promise<Response> {
  const upload = await loadUpload(req, ctx);
  if (!upload) return s3Error(req, 'NoSuchUpload', 'The specified multipart upload does not exist');
  const requested = [...body.matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map(m => ({
    partNumber: Number(/<PartNumber>\s*(\d+)\s*<\/PartNumber>/.exec(m[1])?.[1]),
    etag: unescapeXml(/<ETag>([\s\S]*?)<\/ETag>/.exec(m[1])?.[1] ?? '').trim().replace(/^"|"$/g, ''),
  }));
  if (requested.length === 0 || requested.some(p => !Number.isInteger(p.partNumber))) return s3Error(req, 'MalformedXML', 'The XML you provided was not well-formed');
  for (let i = 1; i < requested.length; i++) {
    if (requested[i].partNumber <= requested[i - 1].partNumber) return s3Error(req, 'InvalidPartOrder', 'The list of parts was not in ascending order');
  }
  const stored = new Map((await listParts(upload.uploadId)).map(p => [p.partNumber, p]));
  const parts: IPartInfo[] = [];
  for (const r of requested) {
    const part = stored.get(r.partNumber);
    if (!part || (r.etag && r.etag !== part.etag)) return s3Error(req, 'InvalidPart', `Part ${r.partNumber} could not be found or its ETag does not match`);
    parts.push(part);
  }
  const size = parts.reduce((sum, p) => sum + p.size, 0);
  const check = await checkWrite(ctx, req.key, size);
  if (!check.ok) return fromObjectError(req, check);

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode('<?xml version="1.0" encoding="UTF-8"?>\n'));
      const timer = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(' '));
        } catch {
          clearInterval(timer);
        }
      }, KEEPALIVE_MS);
      let xml: string;
      const writer = new ShardWriter(size, req.key);
      try {
        for await (const chunk of partsIterable(upload.uploadId, parts)) await writer.write(chunk);
        const result = await writer.finish();
        await commitShards(ctx, req.key, size, result, { contentType: upload.contentType, metadata: upload.metadata, headers: upload.headers }, check.existing);
        await removeUpload(upload.uploadId);
        xml = `<CompleteMultipartUploadResult xmlns="${XMLNS}"><Location>${escapeXml(req.resource)}</Location><Bucket>${ctx.roomId}</Bucket><Key>${escapeXml(req.key)}</Key><ETag>${escapeXml(quoted(result.md5))}</ETag></CompleteMultipartUploadResult>`;
      } catch (err) {
        await writer.abort();
        console.error('[S3] Complete multipart failed:', err instanceof Error ? err.message : err);
        xml = errorXml(req, 'InternalError', 'We encountered an internal error. Please try again.');
      }
      clearInterval(timer);
      controller.enqueue(encoder.encode(xml));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: baseHeaders(req, { 'Content-Type': 'application/xml' }) });
}

// ---------------------------------------------------------------- Dispatch

const BUCKET_SUBRESOURCES_EMPTY: Record<string, [TS3Code, string]> = {
  policy: ['NoSuchBucketPolicy', 'The bucket policy does not exist'],
  cors: ['NoSuchCORSConfiguration', 'The CORS configuration does not exist'],
  lifecycle: ['NoSuchLifecycleConfiguration', 'The lifecycle configuration does not exist'],
  tagging: ['NoSuchTagSet', 'The TagSet does not exist'],
};

// Info: (20261208 - Luphia) CreateBucket：建立服務房間 (房號即 bucket 名稱)
async function createBucketResponse(req: IReq, memberHash: string | null, uploaderName: string | null): Promise<Response> {
  if (!memberHash || !(await isAccountMember(memberHash))) {
    return s3Error(req, 'AccessDenied', 'Creating service rooms needs an access key of a CAFECA account. Sign in with CAFECA on the website, then create a key on the API keys page.');
  }
  const created = await createServiceRoom({ ownerHash: memberHash, ownerName: uploaderName, id: req.bucket });
  if ('error' in created) {
    const code = created.code === 'owned' ? 'BucketAlreadyOwnedByYou' : created.code === 'taken' ? 'BucketAlreadyExists' : created.code === 'limit' ? 'TooManyBuckets' : 'InvalidBucketName';
    return s3Error(req, code, created.error);
  }
  return emptyResponse(req, 200, { Location: `/${created.id}` });
}

// Info: (20261208 - Luphia) DeleteBucket：只限房主、房間必須是空的 (與 S3 相同)
async function deleteBucketResponse(req: IReq, memberHash: string | null): Promise<Response> {
  if (!memberHash) return s3Error(req, 'NoSuchBucket', 'The specified bucket does not exist');
  const deleted = await deleteServiceRoom(req.bucket, memberHash, true);
  if ('error' in deleted) return s3Error(req, deleted.code === 'not_empty' ? 'BucketNotEmpty' : 'NoSuchBucket', deleted.code === 'not_empty' ? deleted.error : 'The specified bucket does not exist');
  return emptyResponse(req, 204);
}

async function bucketRequest(request: Request, req: IReq, ctx: IRoomContext): Promise<Response> {
  const q = req.query;
  switch (req.method) {
    case 'HEAD':
      return emptyResponse(req, 200, { 'x-amz-bucket-region': S3_REGION });
    case 'GET':
      if (q.has('location')) {
        return xmlResponse(req, `<LocationConstraint xmlns="${XMLNS}">${S3_REGION === 'us-east-1' ? '' : S3_REGION}</LocationConstraint>`);
      }
      if (q.has('versioning')) return xmlResponse(req, `<VersioningConfiguration xmlns="${XMLNS}"/>`);
      if (q.has('acl')) {
        return xmlResponse(
          req,
          `<AccessControlPolicy xmlns="${XMLNS}"><Owner><ID>drophere</ID></Owner><AccessControlList><Grant><Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="CanonicalUser"><ID>drophere</ID></Grantee><Permission>FULL_CONTROL</Permission></Grant></AccessControlList></AccessControlPolicy>`
        );
      }
      if (q.has('uploads')) return listUploadsResponse(req, ctx);
      for (const [name, [code, message]] of Object.entries(BUCKET_SUBRESOURCES_EMPTY)) if (q.has(name)) return s3Error(req, code, message);
      if (q.has('versions') || q.has('object-lock') || q.has('encryption') || q.has('replication') || q.has('website') || q.has('logging') || q.has('notification')) {
        return s3Error(req, 'NotImplemented', 'This bucket feature is not supported by DropHere');
      }
      return listObjectsResponse(req, ctx);
    case 'PUT':
      if (q.size > 0) return s3Error(req, 'NotImplemented', 'Changing bucket settings is not supported. Use the room settings on the website.');
      return s3Error(req, ctx.isOwner ? 'BucketAlreadyOwnedByYou' : 'BucketAlreadyExists', ctx.isOwner ? 'You already own this room' : 'This room number is taken');
    case 'POST':
      if (q.has('delete')) return deleteObjectsResponse(req, ctx, await request.text());
      return s3Error(req, 'NotImplemented', 'This request is not supported');
    case 'DELETE':
      return s3Error(req, 'NotImplemented', 'Rooms cannot be deleted through S3; they are removed when they expire. Only service rooms (16-character IDs) can be deleted.');
    default:
      return s3Error(req, 'MethodNotAllowed', 'The specified method is not allowed against this resource');
  }
}

async function objectRequest(
  request: Request,
  req: IReq,
  ctx: IRoomContext,
  payloadHash: string,
  signing: Parameters<typeof s3BodyIterable>[2]['signing'],
  memberHash: string | null,
  uploaderName: string | null
): Promise<Response> {
  const q = req.query;
  switch (req.method) {
    case 'GET':
    case 'HEAD':
      if (q.has('uploadId') && req.method === 'GET') return listPartsResponse(req, ctx);
      if (q.has('tagging')) return xmlResponse(req, `<Tagging xmlns="${XMLNS}"><TagSet/></Tagging>`);
      if (q.has('acl')) {
        return xmlResponse(req, `<AccessControlPolicy xmlns="${XMLNS}"><Owner><ID>drophere</ID></Owner><AccessControlList/></AccessControlPolicy>`);
      }
      return getObjectResponse(req, ctx);
    case 'PUT':
      if (q.has('uploadId') || q.has('partNumber')) return uploadPartResponse(request, req, ctx, payloadHash, signing);
      if (q.has('tagging') || q.has('acl') || q.has('retention') || q.has('legal-hold')) return s3Error(req, 'NotImplemented', 'This object feature is not supported by DropHere');
      if (req.headers.get('x-amz-copy-source')) return copyObjectResponse(req, ctx, memberHash, uploaderName);
      return putObjectResponse(request, req, ctx, payloadHash, signing);
    case 'POST':
      if (q.has('uploads')) return createMultipartResponse(req, ctx);
      if (q.has('uploadId')) return completeMultipartResponse(req, ctx, await request.text());
      return s3Error(req, 'NotImplemented', 'Browser-based POST uploads are not supported; use PUT or a presigned PUT URL');
    case 'DELETE':
      if (q.has('uploadId')) return abortMultipartResponse(req, ctx);
      if (q.has('tagging')) return emptyResponse(req, 204);
      {
        const result = await deleteObject(ctx, req.key);
        if (!result.ok) return fromObjectError(req, result);
        return emptyResponse(req, 204);
      }
    default:
      return s3Error(req, 'MethodNotAllowed', 'The specified method is not allowed against this resource');
  }
}

export function s3Options(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function handleS3(request: Request): Promise<Response> {
  const req = parseRequest(request);
  try {
    const auth = await verifyS3Request({ method: req.method, rawPath: req.rawPath, decodedPath: req.decodedPath, query: [...req.query.entries()], headers: req.headers });
    if (!auth.ok) return s3Error(req, auth.code, auth.message);
    const memberHash = auth.anonymous ? null : auth.key.memberHash;
    const uploaderName = auth.anonymous ? null : auth.key.handle;
    const payloadHash = auth.anonymous ? 'UNSIGNED-PAYLOAD' : auth.payloadHash;
    const signing = auth.anonymous || payloadHash === 'UNSIGNED-PAYLOAD' ? null : auth.signing;

    if (!req.bucket) {
      if (req.method === 'GET' || req.method === 'HEAD') return listBuckets(req, memberHash);
      return s3Error(req, 'MethodNotAllowed', 'The specified method is not allowed against this resource');
    }
    const service = isServiceRoomId(req.bucket);
    if (!isValidRoomId(req.bucket) && !service) {
      if (req.method === 'PUT' && !req.key && req.query.size === 0) {
        return s3Error(req, 'InvalidBucketName', 'New buckets are DropHere service rooms: use 16 hexadecimal characters (8 bytes) as the name, for example a3f09c1e5b7d2048');
      }
      return s3Error(req, 'NoSuchBucket', 'Bucket names are 6-digit DropHere room numbers or 16-character service room IDs');
    }
    if (service && !req.key && req.query.size === 0) {
      if (req.method === 'PUT') return await createBucketResponse(req, memberHash, uploaderName);
      if (req.method === 'DELETE') return await deleteBucketResponse(req, memberHash);
    }
    const password = req.headers.get('x-room-password') ?? req.query.get('x-room-password') ?? null;
    const opened = await openRoom(req.bucket, memberHash, password, uploaderName, clientIdFrom(req.headers));
    if (!opened.ok) return fromObjectError(req, opened);
    if (!req.key) return await bucketRequest(request, req, opened.ctx);
    return await objectRequest(request, req, opened.ctx, payloadHash, signing, memberHash, uploaderName);
  } catch (err) {
    console.error('[S3] Request failed:', err instanceof Error ? err.message : err);
    return s3Error(req, 'InternalError', 'We encountered an internal error. Please try again.');
  }
}

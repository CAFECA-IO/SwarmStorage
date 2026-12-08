import { createHash } from 'crypto';
import { canManageFiles, canUpload, checkRoomAccess, isServiceRoom, uploaderIdFor, type IRoomConfig } from '@/lib/room_access';
import { serviceQuotaBytes, serviceUsedBytes } from '@/lib/service_rooms';
import {
  commitObjectMetadata,
  deleteFile,
  ipfsAdd,
  isValidFilename,
  listRoomFiles,
  readFileMetadata,
  releaseShards,
  type TFileMetadata,
} from '@/lib/room_store';
import { capacityBytes, hasContentAccess, redactFiles, usedBytesOf } from '@/lib/room_paid';
import { DATA_SHARDS, PARITY_SHARDS, SHARD_SIZE, TOTAL_SHARDS, decodeShards, shardSizeFor } from '@/lib/doc_codec';
import { ReedSolomonErasure } from '@/lib/reed_solomon_erasure';
import { guessMimeType } from '@/lib/file_types';
import { IPFS_API_URL } from '@/lib/server_env';
import { GB } from '@/lib/pay_plans';
import { ApiCode } from '@/lib/status';

/**
 * Info: (20261203 - Luphia)
 * 房間物件存取層 (S3 相容介面與 MCP 介面共用)：
 * - 房間 = bucket，檔案路徑 = object key；權限與網頁版相同 (密碼、房主、上傳者、付費進房、允許下載)
 * - 寫入：邊接收邊切成與瀏覽器上傳相同的 Reed-Solomon (8, 5) 分片存入 IPFS，記憶體只用一條帶 (最多 20 MB)
 * - 讀取：逐條帶取回分片，缺少資料分片時以同位分片重建；支援位元組範圍
 */

const rse = new ReedSolomonErasure(DATA_SHARDS, PARITY_SHARDS);
const IPFS_READ_TIMEOUT_MS = 60 * 1000;
const IPFS_WRITE_ATTEMPTS = 3;
export const MAX_OBJECT_SIZE = 5 * 1024 * GB;

export type TObjectErrorCode = 'NoSuchBucket' | 'NoSuchKey' | 'AccessDenied' | 'InvalidArgument' | 'EntityTooLarge' | 'QuotaExceeded' | 'BadDigest' | 'SlowDown';

export interface IObjectError {
  ok: false;
  code: TObjectErrorCode;
  message: string;
}

export interface IRoomContext {
  roomId: string;
  roomPath: string;
  config: IRoomConfig;
  memberHash: string | null;
  isOwner: boolean;
  contentAccess: boolean;
  // Info: (20261203 - Luphia) 上傳者名稱 (金鑰建立時的 CAFECA 代稱)
  uploaderName: string | null;
}

export interface IObjectInfo {
  key: string;
  size: number;
  etag: string;
  lastModified: number;
  contentType: string;
  metadata: Record<string, string>;
  headers: Record<string, string>;
  locked: boolean;
}

const fail = (code: TObjectErrorCode, message: string): IObjectError => ({ ok: false, code, message });

export async function openRoom(
  roomId: string,
  memberHash: string | null,
  password: string | null,
  uploaderName: string | null = null,
  client: string | null = null
): Promise<{ ok: true; ctx: IRoomContext } | IObjectError> {
  const access = await checkRoomAccess(roomId, password, memberHash, client, { allowService: true });
  if (!access.ok) {
    if (access.code === ApiCode.RATE_LIMIT) return fail('SlowDown', access.message);
    if (access.code === ApiCode.UNAUTHORIZED) {
      return fail('AccessDenied', password ? 'Invalid room password' : 'This room has a password. Send it in the x-room-password header (S3) or the password argument (MCP), or use the room owner\'s access key.');
    }
    return fail('NoSuchBucket', access.message === 'Room expired' ? 'The room has expired' : 'The specified room does not exist');
  }
  return {
    ok: true,
    ctx: {
      roomId,
      roomPath: access.roomPath,
      config: access.config,
      memberHash,
      isOwner: access.isOwner,
      contentAccess: await hasContentAccess(access.roomPath, access.config, memberHash),
      uploaderName,
    },
  };
}

const shardsOf = (meta: TFileMetadata): string[] =>
  Array.isArray(meta.shards) ? (meta.shards as unknown[]).filter((c): c is string => typeof c === 'string') : [];

const stringRecord = (value: unknown): Record<string, string> =>
  value && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};

/**
 * Info: (20261203 - Luphia)
 * ETag：伺服器端寫入的物件為內容的 MD5；瀏覽器上傳的檔案沒有 MD5，改用分片 CID 的雜湊並加上 -1
 * (與 S3 分段上傳的格式相同，用戶端不會拿它當 MD5 比對)
 */
export function objectInfoOf(meta: TFileMetadata): IObjectInfo {
  const md5 = typeof meta.md5 === 'string' && /^[0-9a-f]{32}$/.test(meta.md5) ? meta.md5 : null;
  const etag = md5 ?? `${createHash('sha256').update(JSON.stringify(shardsOf(meta))).digest('hex').slice(0, 32)}-1`;
  const time = [meta.editedAt, meta.uploadedAt, meta.repairedAt].find((t): t is number => typeof t === 'number' && t > 0) ?? 0;
  return {
    key: meta.filename,
    size: Number(meta.originalFileSize) || 0,
    etag,
    lastModified: time,
    contentType: (typeof meta.mimeType === 'string' && meta.mimeType) || guessMimeType(meta.filename),
    metadata: stringRecord(meta.s3Metadata),
    headers: stringRecord(meta.s3Headers),
    locked: meta.locked === true,
  };
}

const isUploaderOf = (ctx: IRoomContext, meta: TFileMetadata) => {
  const myId = uploaderIdFor(ctx.roomId, ctx.memberHash);
  return !!myId && meta.uploaderId === myId;
};

// Info: (20261203 - Luphia) 房間的檔案清單 (付費房沒買的人只看得到檔名與大小，或完全看不到)
export async function listObjects(ctx: IRoomContext): Promise<TFileMetadata[]> {
  const files = await listRoomFiles(ctx.roomPath);
  return ctx.contentAccess ? files : redactFiles(files, ctx.config);
}

export async function headObject(ctx: IRoomContext, key: string): Promise<{ ok: true; meta: TFileMetadata } | IObjectError> {
  if (!isValidFilename(key)) return fail('NoSuchKey', 'The specified key does not exist');
  const meta = await readFileMetadata(ctx.roomPath, key);
  if (!meta) return fail('NoSuchKey', 'The specified key does not exist');
  if (!ctx.contentAccess) {
    const visible = redactFiles([meta], ctx.config)[0];
    if (!visible) return fail('NoSuchKey', 'The specified key does not exist');
    return { ok: true, meta: visible };
  }
  return { ok: true, meta };
}

// Info: (20261203 - Luphia) 能否下載內容：付費房要先購買；不允許下載的檔案只有房主與上傳者可以取得
export function readDenied(ctx: IRoomContext, meta: TFileMetadata): string | null {
  if (meta.locked === true || !ctx.contentAccess) return 'Unlock this paid room on the website before downloading';
  if (meta.allowDownload === false && !ctx.isOwner && !isUploaderOf(ctx, meta)) return 'Downloads are turned off for this file';
  return null;
}

async function ipfsCat(cid: string): Promise<Uint8Array | null> {
  try {
    const res = await fetch(`${IPFS_API_URL}/api/v0/cat?arg=${encodeURIComponent(cid)}`, { method: 'POST', signal: AbortSignal.timeout(IPFS_READ_TIMEOUT_MS) });
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

/**
 * Info: (20261203 - Luphia)
 * 讀取一條帶 (5 個資料分片)：先取資料分片，缺少時再取同位分片重建 (舊版上傳沒有真實同位分片則無法重建)
 */
async function readStripe(meta: TFileMetadata, stripe: number, shardSize: number): Promise<Uint8Array> {
  const shards = shardsOf(meta);
  const base = stripe * TOTAL_SHARDS;
  const pieces: (Uint8Array | null)[] = new Array(TOTAL_SHARDS).fill(null);
  const data = await Promise.all(shards.slice(base, base + DATA_SHARDS).map(ipfsCat));
  data.forEach((p, i) => (pieces[i] = p && p.length === shardSize ? p : null));
  if (pieces.slice(0, DATA_SHARDS).some(p => !p)) {
    const algorithm = (meta.algorithm ?? {}) as { parity?: string };
    if (algorithm.parity !== 'reed-solomon') throw new Error('A data shard is unavailable and this file has no parity to rebuild it');
    const parity = await Promise.all(shards.slice(base + DATA_SHARDS, base + TOTAL_SHARDS).map(ipfsCat));
    parity.forEach((p, i) => (pieces[DATA_SHARDS + i] = p && p.length === shardSize ? p : null));
  }
  return decodeShards(pieces, shardSize * DATA_SHARDS, shardSize);
}

/**
 * Info: (20261203 - Luphia)
 * 物件內容串流 (含頭尾的位元組範圍)；邊送出目前的條帶邊預先讀取下一條
 */
export function readObjectStream(meta: TFileMetadata, start: number, end: number): ReadableStream<Uint8Array> {
  const algorithm = (meta.algorithm ?? {}) as { shardSize?: number };
  const shardSize = Number(algorithm.shardSize) || SHARD_SIZE;
  const stripeData = shardSize * DATA_SHARDS;
  const size = Number(meta.originalFileSize) || 0;
  let stripe = Math.floor(start / stripeData);
  const last = size === 0 || end < start ? -1 : Math.floor(end / stripeData);
  let pending: Promise<Uint8Array> | null = stripe <= last ? readStripe(meta, stripe, shardSize) : null;
  pending?.catch(() => undefined);

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!pending || stripe > last) {
        controller.close();
        return;
      }
      try {
        const bytes = await pending;
        const current = stripe;
        stripe += 1;
        pending = stripe <= last ? readStripe(meta, stripe, shardSize) : null;
        pending?.catch(() => undefined);
        const offset = current * stripeData;
        controller.enqueue(bytes.subarray(Math.max(0, start - offset), Math.min(stripeData, end + 1 - offset)));
        if (!pending) controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
}

export async function readObjectBytes(meta: TFileMetadata): Promise<Uint8Array> {
  const size = Number(meta.originalFileSize) || 0;
  const out = new Uint8Array(size);
  let offset = 0;
  const reader = readObjectStream(meta, 0, size - 1).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.set(value, offset);
    offset += value.length;
  }
  return out;
}

async function ipfsAddWithRetry(data: Uint8Array, name: string): Promise<string> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= IPFS_WRITE_ATTEMPTS; attempt++) {
    try {
      return await ipfsAdd(data, name);
    } catch (err) {
      lastError = err;
      await new Promise(resolve => setTimeout(resolve, 500 * attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('IPFS add failed');
}

/**
 * Info: (20261203 - Luphia)
 * 串流寫入分片：大小須事先知道 (決定分片大小，與瀏覽器上傳相同)；
 * 每滿一條帶就計算同位分片並把 8 個分片存入 IPFS；同時計算 MD5 (ETag)
 */
export class ShardWriter {
  private readonly shardSize: number;
  private readonly stripeSize: number;
  private buffer: Uint8Array;
  private filled = 0;
  private written = 0;
  private readonly cids: string[] = [];
  private readonly md5 = createHash('md5');
  private stripeIndex = 0;

  constructor(
    private readonly size: number,
    private readonly name: string
  ) {
    this.shardSize = shardSizeFor(size);
    this.stripeSize = this.shardSize * DATA_SHARDS;
    this.buffer = new Uint8Array(size > 0 ? this.stripeSize : 0);
  }

  get bytesWritten() {
    return this.written;
  }

  async write(chunk: Uint8Array) {
    if (this.written + chunk.length > this.size) throw new Error('The request body is larger than its declared length');
    this.md5.update(chunk);
    this.written += chunk.length;
    let offset = 0;
    while (offset < chunk.length) {
      const take = Math.min(chunk.length - offset, this.stripeSize - this.filled);
      this.buffer.set(chunk.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;
      if (this.filled === this.stripeSize) await this.flush();
    }
  }

  private async flush() {
    const stripe = this.buffer;
    this.buffer = new Uint8Array(this.stripeSize);
    this.filled = 0;
    const set: Uint8Array[] = [
      ...Array.from({ length: DATA_SHARDS }, (_, i) => stripe.subarray(i * this.shardSize, (i + 1) * this.shardSize)),
      ...Array.from({ length: PARITY_SHARDS }, () => new Uint8Array(this.shardSize)),
    ];
    rse.encode(set);
    const base = this.stripeIndex * TOTAL_SHARDS;
    this.stripeIndex += 1;
    const leaf = this.name.split('/').pop() || this.name;
    const cids = await Promise.all(set.map((shard, i) => ipfsAddWithRetry(shard, `${leaf}.part${base + i}`)));
    this.cids.push(...cids);
  }

  async finish(): Promise<{ cids: string[]; md5: string; algorithm: { k: number; m: number; shardSize: number; parity: 'reed-solomon' } }> {
    if (this.written !== this.size) throw new Error('The request body is shorter than its declared length');
    if (this.filled > 0) await this.flush();
    return {
      cids: [...this.cids],
      md5: this.md5.digest('hex'),
      algorithm: { k: DATA_SHARDS, m: PARITY_SHARDS, shardSize: this.shardSize, parity: 'reed-solomon' },
    };
  }

  // Info: (20261203 - Luphia) 失敗或取消：解除已存入的分片 (仍被其他檔案引用的除外)
  async abort() {
    if (this.cids.length) await releaseShards(this.cids).catch(() => undefined);
  }
}

/**
 * Info: (20261203 - Luphia)
 * 寫入前的檢查：需要存取金鑰；覆寫只限上傳者或房主；新檔案依房間上傳權限；容量
 */
export async function checkWrite(ctx: IRoomContext, key: string, size: number): Promise<{ ok: true; existing: TFileMetadata | null } | IObjectError> {
  if (!ctx.memberHash) return fail('AccessDenied', 'Sign requests with an access key to upload or change files');
  if (!isValidFilename(key)) {
    return fail('InvalidArgument', 'Invalid key: use up to 16 folders separated by /, no empty segments, no leading dot, no backslashes or control characters');
  }
  if (size > MAX_OBJECT_SIZE) return fail('EntityTooLarge', 'Your proposed upload exceeds the maximum allowed object size (5 TB)');
  const existing = await readFileMetadata(ctx.roomPath, key);
  if (existing) {
    // Info: (20261208 - Luphia) 服務房間以目前的授權為準，不看是誰上傳的
    if (!canManageFiles(ctx.config, ctx.memberHash) && (isServiceRoom(ctx.config) || !isUploaderOf(ctx, existing))) return fail('AccessDenied', 'Only the uploader or the room owner can overwrite this file');
  } else if (!canUpload(ctx.config, ctx.memberHash)) {
    return fail('AccessDenied', 'Only the room owner can upload to this room');
  }
  const replacing = existing ? Number(existing.originalFileSize) || 0 : 0;
  // Info: (20261208 - Luphia) 服務房間：容量以帳戶計算 (所有服務房間合計)
  if (isServiceRoom(ctx.config)) {
    const used = (await serviceUsedBytes(ctx.config.ownerHash ?? '')).usedBytes - replacing;
    const quota = serviceQuotaBytes();
    if (used + size > quota) {
      return fail('QuotaExceeded', `Your service storage is full (${(used / GB).toFixed(1)} GB of ${(quota / GB).toFixed(1)} GB used across all service rooms). Delete files or rooms to free space; see the Usage page.`);
    }
    return { ok: true, existing };
  }
  const used = usedBytesOf(await listRoomFiles(ctx.roomPath)) - replacing;
  const capacity = capacityBytes(ctx.config);
  if (used + size > capacity) {
    return fail('QuotaExceeded', `This room is full (${(used / GB).toFixed(1)} GB of ${(capacity / GB).toFixed(1)} GB used). Extend the room on the website for more space.`);
  }
  return { ok: true, existing };
}

export interface IPutOptions {
  contentType?: string | null;
  metadata?: Record<string, string>;
  headers?: Record<string, string>;
  // Info: (20261203 - Luphia) 寫完分片、提交前的檢查 (例如內容雜湊)；回傳錯誤訊息則放棄寫入
  beforeCommit?: (md5: string) => IObjectError | null;
}

function buildMetadata(ctx: IRoomContext, key: string, existing: TFileMetadata | null, fields: Partial<TFileMetadata>, options: IPutOptions): TFileMetadata {
  const contentType = options.contentType && options.contentType !== 'binary/octet-stream' ? options.contentType : guessMimeType(key);
  const isUploader = !!existing && isUploaderOf(ctx, existing);
  const saved: TFileMetadata = {
    filename: key,
    ...fields,
    mimeType: contentType,
    allowDownload: existing ? existing.allowDownload !== false : ctx.config.allowDownload !== false,
    uploadedAt: Date.now(),
    uploaderId: existing ? (existing.uploaderId ?? null) : uploaderIdFor(ctx.roomId, ctx.memberHash),
    uploaderName: existing ? (isUploader && ctx.uploaderName ? ctx.uploaderName : (existing.uploaderName ?? null)) : ctx.uploaderName,
    via: 's3',
  };
  if (options.metadata && Object.keys(options.metadata).length) saved.s3Metadata = options.metadata;
  if (options.headers && Object.keys(options.headers).length) saved.s3Headers = options.headers;
  return saved;
}

/**
 * Info: (20261203 - Luphia)
 * 寫入物件 (整個內容以串流提供，大小須與 size 相同)
 */
export async function putObject(
  ctx: IRoomContext,
  key: string,
  size: number,
  body: AsyncIterable<Uint8Array>,
  options: IPutOptions = {}
): Promise<{ ok: true; meta: TFileMetadata } | IObjectError> {
  const check = await checkWrite(ctx, key, size);
  if (!check.ok) return check;
  const writer = new ShardWriter(size, key);
  let result: Awaited<ReturnType<ShardWriter['finish']>>;
  try {
    for await (const chunk of body) await writer.write(chunk);
    result = await writer.finish();
  } catch (err) {
    await writer.abort();
    throw err;
  }
  const rejected = options.beforeCommit?.(result.md5) ?? null;
  if (rejected) {
    await writer.abort();
    return rejected;
  }
  return { ok: true, meta: await commitShards(ctx, key, size, result, options, check.existing) };
}

/**
 * Info: (20261203 - Luphia)
 * 分片已存好：寫入 metadata (以最新的同名檔案為覆寫對象，舊分片由 commitObjectMetadata 釋放)
 */
export async function commitShards(
  ctx: IRoomContext,
  key: string,
  size: number,
  result: Awaited<ReturnType<ShardWriter['finish']>>,
  options: IPutOptions,
  existing: TFileMetadata | null
): Promise<TFileMetadata> {
  const latest = await readFileMetadata(ctx.roomPath, key);
  const saved = buildMetadata(ctx, key, latest ?? existing, { originalFileSize: size, shards: result.cids, algorithm: result.algorithm, md5: result.md5 }, options);
  await commitObjectMetadata(ctx.roomId, ctx.roomPath, saved, latest);
  return saved;
}

/**
 * Info: (20261203 - Luphia)
 * 複製物件：沿用來源的分片 (不重新上傳)，目的地依寫入規則檢查
 */
export async function copyObject(
  source: IRoomContext,
  sourceKey: string,
  target: IRoomContext,
  targetKey: string,
  replace: IPutOptions | null
): Promise<{ ok: true; meta: TFileMetadata } | IObjectError> {
  const head = await headObject(source, sourceKey);
  if (!head.ok) return head;
  const denied = readDenied(source, head.meta);
  if (denied) return fail('AccessDenied', denied);
  const info = objectInfoOf(head.meta);
  const check = await checkWrite(target, targetKey, info.size);
  if (!check.ok) return check;
  const options: IPutOptions = replace ?? { contentType: info.contentType, metadata: info.metadata, headers: info.headers };
  const fields: Partial<TFileMetadata> = {
    originalFileSize: info.size,
    shards: shardsOf(head.meta),
    algorithm: head.meta.algorithm,
  };
  if (typeof head.meta.md5 === 'string') fields.md5 = head.meta.md5;
  const saved = buildMetadata(target, targetKey, check.existing, fields, options);
  await commitObjectMetadata(target.roomId, target.roomPath, saved, check.existing);
  return { ok: true, meta: saved };
}

// Info: (20261203 - Luphia) 刪除物件 (上傳者或房主)；不存在視為成功 (與 S3 相同)
export async function deleteObject(ctx: IRoomContext, key: string): Promise<{ ok: true; deleted: boolean } | IObjectError> {
  if (!ctx.memberHash) return fail('AccessDenied', 'Sign requests with an access key to delete files');
  if (!isValidFilename(key)) return { ok: true, deleted: false };
  const result = await deleteFile(ctx.roomId, ctx.roomPath, ctx.config, ctx.memberHash, key);
  if (result.ok) return { ok: true, deleted: true };
  if (result.status === 'not_found') return { ok: true, deleted: false };
  return fail('AccessDenied', result.message);
}

// Info: (20261203 - Luphia) 把 Uint8Array 包成非同步可迭代 (MCP 寫入小檔案時使用)
export async function* bytesIterable(bytes: Uint8Array, chunkSize = 1024 * 1024): AsyncIterable<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += chunkSize) yield bytes.subarray(offset, offset + chunkSize);
}

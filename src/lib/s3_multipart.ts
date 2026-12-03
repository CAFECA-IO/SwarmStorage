import { createHash, randomBytes } from 'crypto';
import { createReadStream, createWriteStream, promises as fs } from 'fs';
import path from 'path';
import { DROPHERE_DATA_DIR } from '@/lib/server_env';

/**
 * Info: (20261203 - Luphia)
 * S3 分段上傳 (multipart upload) 的暫存：DROPHERE_DATA_DIR/s3-multipart/<uploadId>/
 * - upload.json：房間、key、發起者、Content-Type 與自訂 metadata
 * - part-00001 …：各分段內容；part-00001.json：大小與 MD5
 * 完成時依序讀出各分段並切成分片存入 IPFS，之後刪除暫存；超過 7 天未完成的上傳自動清除
 */

const BASE_DIR = path.join(DROPHERE_DATA_DIR, 's3-multipart');
const STALE_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
export const MAX_PART_NUMBER = 10000;
export const MAX_PART_SIZE = 5 * 1024 * 1024 * 1024;

export interface IMultipartUpload {
  uploadId: string;
  roomId: string;
  key: string;
  memberHash: string;
  initiated: number;
  contentType: string | null;
  metadata: Record<string, string>;
  headers: Record<string, string>;
}

export interface IPartInfo {
  partNumber: number;
  size: number;
  etag: string;
  lastModified: number;
}

const dirOf = (uploadId: string) => path.join(BASE_DIR, uploadId);
const partFile = (uploadId: string, partNumber: number) => path.join(dirOf(uploadId), `part-${String(partNumber).padStart(5, '0')}`);
const isUploadId = (value: string) => /^[0-9a-f]{32}$/.test(value);

let lastCleanup = 0;

async function cleanupStale() {
  const now = Date.now();
  if (now - lastCleanup < CLEANUP_INTERVAL_MS) return;
  lastCleanup = now;
  let entries: string[] = [];
  try {
    entries = await fs.readdir(BASE_DIR);
  } catch {
    return;
  }
  for (const id of entries) {
    if (!isUploadId(id)) continue;
    const upload = await getUpload(id);
    if (!upload || now - upload.initiated > STALE_MS) await fs.rm(dirOf(id), { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function createUpload(fields: Omit<IMultipartUpload, 'uploadId' | 'initiated'>): Promise<IMultipartUpload> {
  cleanupStale().catch(() => undefined);
  const upload: IMultipartUpload = { ...fields, uploadId: randomBytes(16).toString('hex'), initiated: Date.now() };
  await fs.mkdir(dirOf(upload.uploadId), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dirOf(upload.uploadId), 'upload.json'), JSON.stringify(upload));
  return upload;
}

export async function getUpload(uploadId: string): Promise<IMultipartUpload | null> {
  if (!isUploadId(uploadId)) return null;
  try {
    return JSON.parse(await fs.readFile(path.join(dirOf(uploadId), 'upload.json'), 'utf-8')) as IMultipartUpload;
  } catch {
    return null;
  }
}

export async function listUploads(roomId: string): Promise<IMultipartUpload[]> {
  let entries: string[] = [];
  try {
    entries = await fs.readdir(BASE_DIR);
  } catch {
    return [];
  }
  const uploads: IMultipartUpload[] = [];
  for (const id of entries) {
    const upload = await getUpload(id);
    if (upload && upload.roomId === roomId) uploads.push(upload);
  }
  return uploads.sort((a, b) => (a.key === b.key ? a.initiated - b.initiated : a.key < b.key ? -1 : 1));
}

/**
 * Info: (20261203 - Luphia)
 * 寫入一個分段 (先寫暫存檔，完整收到後才改名，失敗不留半個分段)
 */
export async function writePart(uploadId: string, partNumber: number, body: AsyncIterable<Uint8Array>, maxSize: number): Promise<IPartInfo> {
  const target = partFile(uploadId, partNumber);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const md5 = createHash('md5');
  let size = 0;
  const out = createWriteStream(tmp, { mode: 0o600 });
  try {
    for await (const chunk of body) {
      size += chunk.length;
      if (size > maxSize) throw new Error('The part is larger than its declared length');
      md5.update(chunk);
      if (!out.write(chunk)) await new Promise<void>(resolve => out.once('drain', () => resolve()));
    }
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  } catch (err) {
    out.destroy();
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  const info: IPartInfo = { partNumber, size, etag: md5.digest('hex'), lastModified: Date.now() };
  await fs.rename(tmp, target);
  await fs.writeFile(`${target}.json`, JSON.stringify(info));
  return info;
}

export async function listParts(uploadId: string): Promise<IPartInfo[]> {
  let entries: string[] = [];
  try {
    entries = await fs.readdir(dirOf(uploadId));
  } catch {
    return [];
  }
  const parts: IPartInfo[] = [];
  for (const name of entries) {
    if (!/^part-\d{5}\.json$/.test(name)) continue;
    try {
      parts.push(JSON.parse(await fs.readFile(path.join(dirOf(uploadId), name), 'utf-8')) as IPartInfo);
    } catch {
      // Info: (20261203 - Luphia) 寫到一半的分段：略過
    }
  }
  return parts.sort((a, b) => a.partNumber - b.partNumber);
}

// Info: (20261203 - Luphia) 依序讀出選定分段的內容
export async function* partsIterable(uploadId: string, parts: IPartInfo[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) {
    for await (const chunk of createReadStream(partFile(uploadId, part.partNumber), { highWaterMark: 1024 * 1024 })) {
      yield chunk as Uint8Array;
    }
  }
}

export async function removeUpload(uploadId: string) {
  if (!isUploadId(uploadId)) return;
  await fs.rm(dirOf(uploadId), { recursive: true, force: true });
}

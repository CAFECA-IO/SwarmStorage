import { promises as fs } from 'fs';
import path from 'path';
import {
  ROOM_BASE_DIR,
  canManageFiles,
  canUpload,
  hashPassword,
  isRoomOwner,
  isValidNewPassword,
  MIN_PASSWORD_LENGTH,
  isServiceRoom,
  isStoredRoomId,
  isValidRoomId,
  readRoomConfig,
  uploaderIdFor,
  writeRoomConfig,
  type IRoomConfig,
  type TUploadPolicy,
} from '@/lib/room_access';
import { endCall } from '@/lib/call_service';
import { announceFile, announceFileRemoved, closeRoom, onlineCount, uploadingCount } from '@/lib/chat_hub';
import { forgetRoomMessages } from '@/lib/chat_store';
import { notifyDocChangedElsewhere } from '@/lib/doc_invalidate';
import { IPFS_API_URL } from '@/lib/server_env';
import { GB, type IRoomPayInfo } from '@/lib/pay_plans';
import { capacityBytes, hasContentAccess, usedBytesOf } from '@/lib/room_paid';

const formatGb = (bytes: number) => `${(bytes / GB).toFixed(bytes < 10 * GB ? 1 : 0)} GB`;
import { DATA_SHARDS, PARITY_SHARDS, SHARD_SIZE, decodeShards, encodeShards } from '@/lib/doc_codec';
import { reassignAccessKeys } from '@/lib/access_keys';
import { withIpfsAddSlot, withIpfsUnpinSlot } from '@/lib/ipfs_limit';

/**
 * Info: (20261106 - Luphia)
 * 房間資料存取 (伺服器端)：建立房間、房間清單、檔案 metadata、刪除 (可復原) 與清理
 */

const TRASH_DIR = '.trash';
// Info: (20261106 - Luphia) 刪除後可復原的時間
export const DELETE_UNDO_MS = 10 * 1000;
// Info: (20261106 - Luphia) 沒有檔案、沒有人在線的房間保留 24 小時
const EMPTY_ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;
const MAX_ROOM_NAME = 60;
export const RETENTION_MINUTES = [10, 60, 1440, 10080];

const RESERVED_NAMES = ['_config', 'metadata', 'password.hash', 'expiration'];

export type TFileMetadata = Record<string, unknown> & {
  filename: string;
  shards?: unknown;
  uploaderId?: string | null;
  // Info: (20261108 - Luphia) 上傳者的 CAFECA 代稱 (以 CAFECA 登入時由伺服器填入，用戶端提供的值一律忽略)
  uploaderName?: string | null;
};

export interface IRoomSummary {
  roomNumber: string;
  name: string;
  listed: boolean;
  hasPassword: boolean;
  uploadPolicy: TUploadPolicy;
  // Info: (20261106 - Luphia) 受密碼保護且非建立者時不提供檔案數量與大小
  fileCount: number | null;
  totalSize: number | null;
  online: number;
  uploading: number;
  expiresAt: number | null;
  createdAt: number | null;
  isOwner: boolean;
}

export interface IRoomSettings {
  roomNumber: string;
  name: string;
  listed: boolean;
  uploadPolicy: TUploadPolicy;
  allowDownload: boolean;
  hasPassword: boolean;
  expiresAt: number | null;
  minutes: number | null;
  isOwner: boolean;
  canUpload: boolean;
  myUploaderId: string | null;
  serverTime: number;
  // Info: (20261120 - Luphia) 方案、容量與付費進房 (只有 GET 設定時提供)
  pay?: IRoomPayInfo;
}

// Info: (20261108 - Luphia) 資料夾上傳：filename 為以 / 分隔的相對路徑 (例：experiment/raw/run-001.csv)
export const MAX_PATH_LENGTH = 1024;
export const MAX_FOLDER_DEPTH = 16;
const MAX_SEGMENT_LENGTH = 255;

export const isValidFilename = (filename: unknown): filename is string => {
  if (typeof filename !== 'string' || filename.length === 0 || filename.length > MAX_PATH_LENGTH) return false;
  // Info: (20261108 - Luphia) 不允許反斜線與控制字元；開頭不可為 . (避免 .trash 等內部目錄)
  if (/[\\\u0000-\u001f\u007f]/.test(filename) || filename.startsWith('.')) return false;
  const segments = filename.split('/');
  if (segments.length > MAX_FOLDER_DEPTH + 1) return false;
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.length > MAX_SEGMENT_LENGTH || seg !== seg.trim())) return false;
  return segments.length > 1 || !RESERVED_NAMES.includes(filename);
};

export const roomDisplayName = (roomId: string, config: IRoomConfig) => config.name?.trim() || `Room ${roomId}`;

export const sanitizeRoomName = (name: unknown): string =>
  typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, MAX_ROOM_NAME) : '';

const roomPathOf = (roomId: string) => path.join(ROOM_BASE_DIR, roomId);
/**
 * Info: (20261108 - Luphia)
 * metadata 依資料夾結構存放：資料夾 a/b 存成 a.dir/b.dir/ (加上 .dir 後綴，避免與同名檔案的 metadata 衝突)
 */
const DIR_SUFFIX = '.dir';
const storagePathOf = (base: string, filename: string) => {
  const segments = filename.split('/');
  const leaf = segments.pop() as string;
  return path.join(base, ...segments.map(seg => `${seg}${DIR_SUFFIX}`), `${leaf}.json`);
};
const metadataPathOf = (roomPath: string, filename: string) => storagePathOf(roomPath, filename);
const trashPathOf = (roomPath: string, filename: string) => storagePathOf(path.join(roomPath, TRASH_DIR), filename);
const ROOT_SKIP = ['_config.json', 'metadata.json', 'expiration.json'];

// Info: (20261108 - Luphia) 列出某個目錄下 (含子資料夾) 的所有 metadata 檔案路徑
async function walkMetadataFiles(base: string, root = true): Promise<string[]> {
  let entries: import('fs').Dirent[] = [];
  try {
    entries = await fs.readdir(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(base, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.endsWith(DIR_SUFFIX)) files.push(...(await walkMetadataFiles(full, false)));
    } else if (entry.isFile() && entry.name.endsWith('.json') && !(root && ROOT_SKIP.includes(entry.name))) {
      files.push(full);
    }
  }
  return files;
}

// Info: (20261108 - Luphia) 刪除檔案後移除變空的資料夾 (直到 base 為止)
async function pruneEmptyDirs(base: string, file: string) {
  let dir = path.dirname(file);
  while (dir.startsWith(base + path.sep) && dir !== base) {
    try {
      await fs.rmdir(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

async function writeMetadataFile(target: string, data: unknown) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify(data, null, 2));
  invalidateRoomFiles();
}

/**
 * Info: (20261208 - Luphia)
 * 檔案清單快取 (分片下載的權限檢查用：每個檔案有很多分片，不能每個分片都重新掃描房間)
 * - 任何 metadata 寫入或刪除時整個清空；另有 30 秒上限
 * - 掛在 globalThis：S3 (Pages Router) 與其他 API 路由是分開打包的模組，需共用同一份才能互相清除
 * - 找不到時呼叫端應以 fresh 重新讀取一次再判斷 (其他程序寫入時不會清除這份快取)
 */
const FILES_CACHE_TTL_MS = 30 * 1000;
const globalForFiles = globalThis as unknown as { dropHereRoomFiles?: Map<string, { at: number; files: Promise<TFileMetadata[]> }> };
const filesCache = (globalForFiles.dropHereRoomFiles ??= new Map());

export function invalidateRoomFiles() {
  filesCache.clear();
}

export function cachedRoomFiles(roomPath: string, fresh = false): Promise<TFileMetadata[]> {
  const now = Date.now();
  const hit = filesCache.get(roomPath);
  if (!fresh && hit && now - hit.at < FILES_CACHE_TTL_MS) return hit.files;
  const files = listRoomFiles(roomPath);
  filesCache.set(roomPath, { at: now, files });
  if (filesCache.size > 500) filesCache.delete(filesCache.keys().next().value as string);
  return files;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

export async function listRoomFiles(roomPath: string): Promise<TFileMetadata[]> {
  const files: TFileMetadata[] = [];
  for (const file of await walkMetadataFiles(roomPath)) {
    try {
      const metadata = JSON.parse(await fs.readFile(file, 'utf-8'));
      if (metadata && typeof metadata.filename === 'string') files.push(metadata);
    } catch {
      // Info: (20261106 - Luphia) 略過格式錯誤的檔案
    }
  }
  return files;
}

const settingsFor = (roomId: string, config: IRoomConfig, memberHash: string | null): IRoomSettings => ({
  roomNumber: roomId,
  name: roomDisplayName(roomId, config),
  listed: !!config.listed,
  uploadPolicy: config.uploadPolicy ?? 'everyone',
  allowDownload: config.allowDownload !== false,
  hasPassword: !!config.passwordHash,
  expiresAt: config.expiration?.expiresAt ?? null,
  minutes: config.expiration?.minutes ?? null,
  isOwner: isRoomOwner(config, memberHash),
  canUpload: canUpload(config, memberHash),
  myUploaderId: uploaderIdFor(roomId, memberHash),
  serverTime: Date.now(),
});

export const getRoomSettings = settingsFor;

// Info: (20261106 - Luphia) 廣播給房間成員的設定 (不含個人欄位)
export const publicSettings = (roomId: string, config: IRoomConfig) => {
  const { isOwner, canUpload: _canUpload, myUploaderId, serverTime, ...rest } = settingsFor(roomId, config, null);
  void isOwner;
  void _canUpload;
  void myUploaderId;
  void serverTime;
  return rest;
};

/**
 * Info: (20261106 - Luphia)
 * 建立房間：由建立者一次指定名稱、公開、上傳權限、下載、密碼與保存時間
 */
export async function createRoom(options: {
  name: unknown;
  listed: unknown;
  uploadPolicy: unknown;
  allowDownload: unknown;
  password: unknown;
  minutes: unknown;
  ownerHash: string;
  // Info: (20261122 - Luphia) 建立時選擇收費 (價格)；由呼叫端先檢查 CAFECA 實名與付款功能
  paidPrice?: number | null;
}): Promise<{ roomNumber: string } | { error: string }> {
  const minutes = Number(options.minutes);
  if (!RETENTION_MINUTES.includes(minutes)) return { error: 'Invalid retention' };
  if (options.uploadPolicy !== 'owner' && options.uploadPolicy !== 'everyone') return { error: 'Invalid upload policy' };
  if (options.password !== undefined && options.password !== null && options.password !== '' && !isValidNewPassword(options.password)) {
    return { error: `The password must be ${MIN_PASSWORD_LENGTH} to 128 characters` };
  }

  await fs.mkdir(ROOM_BASE_DIR, { recursive: true });
  for (let attempt = 0; attempt < 100; attempt++) {
    const roomNumber = Math.floor(Math.random() * 1000000).toString().padStart(6, '0');
    const roomPath = roomPathOf(roomNumber);
    try {
      await fs.mkdir(roomPath);
    } catch {
      continue;
    }
    const now = Date.now();
    const config: IRoomConfig = {
      name: sanitizeRoomName(options.name) || undefined,
      listed: options.listed !== false,
      uploadPolicy: options.uploadPolicy,
      allowDownload: options.allowDownload !== false,
      ownerHash: options.ownerHash,
      createdAt: now,
      expiration: { expiresAt: now + minutes * 60 * 1000, setAt: now, minutes },
    };
    if (typeof options.password === 'string' && options.password) config.passwordHash = await hashPassword(options.password);
    // Info: (20261122 - Luphia) 收費房：先記下價格，只有房主上傳；延長到 30 天以上並設定收款地址後才開始賣
    if (options.paidPrice) {
      config.uploadPolicy = 'owner';
      config.paid = {
        enabled: false,
        price: options.paidPrice,
        payout: null,
        payoutVerifiedAt: null,
        ownerName: null,
        previewNames: true,
        previewFiles: [],
        lastSaleAt: null,
        setupPending: true,
      };
    }
    await writeRoomConfig(roomPath, config);
    return { roomNumber };
  }
  return { error: 'Failed to generate a unique room number' };
}

/**
 * Info: (20261106 - Luphia)
 * 房間清單：公開的房間 + 自己建立的房間 + 指定房號 (最近造訪)
 */
export async function listRooms(memberHash: string | null, include: string[]): Promise<IRoomSummary[]> {
  await cleanupRooms();
  let entries: string[] = [];
  try {
    entries = await fs.readdir(ROOM_BASE_DIR);
  } catch {
    return [];
  }
  const wanted = new Set(include.filter(isValidRoomId));
  const now = Date.now();
  const rooms: IRoomSummary[] = [];

  for (const roomId of entries) {
    if (!isValidRoomId(roomId)) continue;
    const roomPath = roomPathOf(roomId);
    const config = await readRoomConfig(roomPath);
    const expiresAt = config.expiration?.expiresAt ?? null;
    if (expiresAt !== null && now > expiresAt) continue;
    const isOwner = isRoomOwner(config, memberHash);
    if (!config.listed && !isOwner && !wanted.has(roomId)) continue;

    const hidden = !!config.passwordHash && !isOwner;
    let fileCount: number | null = null;
    let totalSize: number | null = null;
    if (!hidden) {
      const files = await listRoomFiles(roomPath);
      fileCount = files.length;
      totalSize = files.reduce((sum, f) => sum + (typeof f.originalFileSize === 'number' ? f.originalFileSize : 0), 0);
    }

    rooms.push({
      roomNumber: roomId,
      name: roomDisplayName(roomId, config),
      listed: !!config.listed,
      hasPassword: !!config.passwordHash,
      uploadPolicy: config.uploadPolicy ?? 'everyone',
      fileCount,
      totalSize,
      online: onlineCount(roomId),
      uploading: uploadingCount(roomId),
      expiresAt,
      createdAt: config.createdAt ?? null,
      isOwner,
    });
  }
  return rooms;
}

/**
 * Info: (20261106 - Luphia)
 * 更新房間設定 (僅限建立者)
 */
export async function updateRoomSettings(
  roomPath: string,
  config: IRoomConfig,
  patch: Record<string, unknown>
): Promise<IRoomConfig | { error: string }> {
  const next: IRoomConfig = { ...config };
  if ('name' in patch) next.name = sanitizeRoomName(patch.name) || undefined;
  if ('listed' in patch) {
    if (typeof patch.listed !== 'boolean') return { error: 'Invalid listed value' };
    next.listed = patch.listed;
  }
  if ('uploadPolicy' in patch) {
    if (patch.uploadPolicy !== 'owner' && patch.uploadPolicy !== 'everyone') return { error: 'Invalid upload policy' };
    next.uploadPolicy = patch.uploadPolicy;
  }
  if ('allowDownload' in patch) {
    if (typeof patch.allowDownload !== 'boolean') return { error: 'Invalid allowDownload value' };
    next.allowDownload = patch.allowDownload;
  }
  if ('password' in patch) {
    if (patch.password === null || patch.password === '') delete next.passwordHash;
    else if (isValidNewPassword(patch.password)) next.passwordHash = await hashPassword(patch.password);
    else return { error: `The password must be ${MIN_PASSWORD_LENGTH} to 128 characters` };
  }
  if ('minutes' in patch) {
    const minutes = Number(patch.minutes);
    if (!RETENTION_MINUTES.includes(minutes)) return { error: 'Invalid retention' };
    const now = Date.now();
    next.expiration = { expiresAt: now + minutes * 60 * 1000, setAt: now, minutes };
  }
  await writeRoomConfig(roomPath, next);
  return next;
}

async function findFreeFilename(roomPath: string, filename: string): Promise<string> {
  // Info: (20261108 - Luphia) 只改最後一段的檔名，資料夾路徑不變
  const slash = filename.lastIndexOf('/');
  const dirPart = slash >= 0 ? filename.slice(0, slash + 1) : '';
  const leaf = filename.slice(slash + 1);
  const dot = leaf.lastIndexOf('.');
  const base = dirPart + (dot > 0 ? leaf.slice(0, dot) : leaf);
  const ext = dot > 0 ? leaf.slice(dot) : '';
  for (let n = 1; n < 1000; n++) {
    const candidate = `${base} (${n})${ext}`;
    if (!(await exists(metadataPathOf(roomPath, candidate))) && !(await exists(trashPathOf(roomPath, candidate)))) return candidate;
  }
  return `${base} (${Date.now()})${ext}`;
}

const sameExceptShards = (a: TFileMetadata, b: TFileMetadata) => {
  const strip = ({ shards, repairedAt, ...rest }: TFileMetadata) => {
    void shards;
    void repairedAt;
    return JSON.stringify(rest);
  };
  return strip({ ...a, uploaderId: null }) === strip({ ...b, uploaderId: null });
};

export type TSaveFileResult = { ok: true; metadata: TFileMetadata } | { ok: false; status: 'forbidden' | 'invalid'; message: string };

/**
 * Info: (20261106 - Luphia)
 * 儲存檔案 metadata 並記錄上傳者：
 * - 新檔案：檢查上傳權限，記錄上傳者代號
 * - 同名檔案：上傳者或建立者可覆寫；其他人只能更新分片 (修復)；新上傳則自動改名
 * Info: (20261108 - Luphia) uploaderName 只由伺服器依登入身分填入
 */
export async function saveFileMetadata(
  roomId: string,
  roomPath: string,
  config: IRoomConfig,
  memberHash: string | null,
  incoming: TFileMetadata,
  uploadId: string | null,
  uploaderName: string | null = null,
  bundleId: string | null = null
): Promise<TSaveFileResult> {
  if (!isValidFilename(incoming.filename)) return { ok: false, status: 'invalid', message: 'Invalid filename' };
  const myId = uploaderIdFor(roomId, memberHash);
  const owner = isRoomOwner(config, memberHash);
  const targetPath = metadataPathOf(roomPath, incoming.filename);

  let existing: TFileMetadata | null = null;
  try {
    existing = JSON.parse(await fs.readFile(targetPath, 'utf-8'));
  } catch {
    existing = null;
  }

  // Info: (20261120 - Luphia) 容量：免費房間 FREE_ROOM_GB，付費延長後依方案
  const isRepair = !!existing && !uploadId && sameExceptShards(existing, incoming);
  if (!isRepair) {
    const incomingSize = Number(incoming.originalFileSize) || 0;
    const replacing = existing && ((myId && existing.uploaderId === myId) || owner) ? Number(existing.originalFileSize) || 0 : 0;
    const used = usedBytesOf(await listRoomFiles(roomPath)) - replacing;
    const capacity = capacityBytes(config);
    if (used + incomingSize > capacity) {
      return { ok: false, status: 'forbidden', message: `This room is full (${formatGb(used)} of ${formatGb(capacity)} used). Extend the room for more space.` };
    }
  } else if (!(await hasContentAccess(roomPath, config, memberHash))) {
    // Info: (20261120 - Luphia) 付費房：沒有權限的人不能修復 (避免替換分片)
    return { ok: false, status: 'forbidden', message: 'Unlock this room first' };
  }

  let saved: TFileMetadata;
  if (!existing) {
    if (!canUpload(config, memberHash)) return { ok: false, status: 'forbidden', message: 'Only the room owner can upload' };
    saved = { ...incoming, uploaderId: myId, uploaderName };
  } else if ((myId && existing.uploaderId === myId) || owner) {
    const isUploader = !!myId && existing.uploaderId === myId;
    saved = {
      ...incoming,
      uploaderId: existing.uploaderId ?? null,
      uploaderName: isUploader && uploaderName ? uploaderName : (existing.uploaderName ?? null),
    };
  } else if (!uploadId && sameExceptShards(existing, incoming)) {
    // Info: (20261106 - Luphia) 修復：任何人都可以補回遺失的分片
    saved = { ...existing, shards: incoming.shards, repairedAt: incoming.repairedAt };
  } else if (uploadId) {
    if (!canUpload(config, memberHash)) return { ok: false, status: 'forbidden', message: 'Only the room owner can upload' };
    const filename = await findFreeFilename(roomPath, incoming.filename);
    saved = { ...incoming, filename, uploaderId: myId, uploaderName };
  } else {
    return { ok: false, status: 'forbidden', message: 'Only the uploader or the room owner can change this file' };
  }

  await writeMetadataFile(metadataPathOf(roomPath, saved.filename), saved);
  announceFile(roomId, saved, uploadId, bundleId);
  notifyDocChangedElsewhere(roomId, saved.filename);
  return { ok: true, metadata: saved };
}

export async function readFileMetadata(roomPath: string, filename: string): Promise<TFileMetadata | null> {
  if (!isValidFilename(filename)) return null;
  try {
    return JSON.parse(await fs.readFile(metadataPathOf(roomPath, filename), 'utf-8'));
  } catch {
    return null;
  }
}

const shardsOf = (metadata: TFileMetadata | null): string[] =>
  metadata && Array.isArray(metadata.shards) ? (metadata.shards as unknown[]).filter((c): c is string => typeof c === 'string') : [];

/**
 * Info: (20261118 - Luphia)
 * 由伺服器取得房間檔案內容 (文件共筆載入)：讀取分片並以 Reed-Solomon 補回遺失的資料分片
 */
export async function readRoomFileBytes(metadata: TFileMetadata): Promise<Uint8Array> {
  const shards = shardsOf(metadata);
  const size = Number(metadata.originalFileSize) || 0;
  const algorithm = (metadata.algorithm ?? {}) as { shardSize?: number };
  const shardSize = Number(algorithm.shardSize) || SHARD_SIZE;
  if (shards.length === 0) return new Uint8Array(0);
  const pieces = await Promise.all(
    shards.map(async cid => {
      try {
        const res = await fetch(`${IPFS_API_URL}/api/v0/cat?arg=${encodeURIComponent(cid)}`, { method: 'POST', signal: AbortSignal.timeout(30 * 1000) });
        return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
      } catch {
        return null;
      }
    })
  );
  return decodeShards(pieces, size, shardSize);
}

export async function ipfsAdd(data: Uint8Array, name: string): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([data as unknown as BlobPart]), name);
  // Info: (20261214 - Luphia) 與瀏覽器上傳共用整台伺服器的寫入額度；逾時從取得額度後才開始計算
  return withIpfsAddSlot(async () => {
    const res = await fetch(`${IPFS_API_URL}/api/v0/add?pin=true`, { method: 'POST', body: form, signal: AbortSignal.timeout(120 * 1000) });
    if (!res.ok) throw new Error(`IPFS add failed (${res.status})`);
    return (await res.json()).Hash as string;
  });
}

// Info: (20261120 - Luphia) 依瀏覽器上傳相同的格式切分片 (Reed-Solomon) 並存入 IPFS
async function storeShards(bytes: Uint8Array, filename: string, onShard?: (done: number, total: number) => void) {
  const { shardSize, shards } = encodeShards(bytes);
  const base = filename.split('/').pop() || filename;
  let done = 0;
  const cids: string[] = new Array(shards.length);
  // Info: (20261120 - Luphia) 同時最多 4 個分片
  for (let i = 0; i < shards.length; i += 4) {
    await Promise.all(
      shards.slice(i, i + 4).map(async (shard, j) => {
        cids[i + j] = await ipfsAdd(shard, `${base}.part${i + j}`);
        done += 1;
        onShard?.(done, shards.length);
      })
    );
  }
  return { cids, algorithm: { k: DATA_SHARDS, m: PARITY_SHARDS, shardSize, parity: 'reed-solomon' as const } };
}

// Info: (20261120 - Luphia) 房間裡沒人用過的資料夾名稱：「名稱」、「名稱 (2)」…
export async function freeFolderName(roomPath: string, folder: string): Promise<string> {
  const taken = new Set((await listRoomFiles(roomPath)).map(f => f.filename));
  const inUse = (name: string) => taken.has(name) || [...taken].some(f => f.startsWith(`${name}/`));
  if (!inUse(folder)) return folder;
  for (let n = 2; n < 1000; n++) if (!inUse(`${folder} (${n})`)) return `${folder} (${n})`;
  return `${folder} (${Date.now()})`;
}

/**
 * Info: (20261120 - Luphia)
 * 由伺服器新增檔案 (例如 PDF 壓縮分割的結果)：同名時自動改名；上傳者為發起的人
 */
export async function writeServerFile(
  roomId: string,
  roomPath: string,
  filename: string,
  bytes: Uint8Array,
  options: { mimeType: string; memberHash: string | null; name: string | null; allowDownload: boolean; onShard?: (done: number, total: number) => void }
): Promise<TFileMetadata> {
  if (!isValidFilename(filename)) throw new Error('Invalid filename');
  const target = (await exists(metadataPathOf(roomPath, filename))) ? await findFreeFilename(roomPath, filename) : filename;
  const { cids, algorithm } = await storeShards(bytes, target, options.onShard);
  const saved: TFileMetadata = {
    filename: target,
    originalFileSize: bytes.length,
    mimeType: options.mimeType,
    shards: cids,
    algorithm,
    allowDownload: options.allowDownload,
    uploadedAt: Date.now(),
    uploaderId: uploaderIdFor(roomId, options.memberHash),
    uploaderName: options.name,
  };
  await writeMetadataFile(metadataPathOf(roomPath, target), saved);
  announceFile(roomId, saved, null);
  return saved;
}

/**
 * Info: (20261118 - Luphia)
 * 由伺服器寫入文件新版本 (共筆存檔)：分片格式與瀏覽器上傳相同；保留原上傳者與下載設定，
 * 新檔案的上傳者為建立的人；舊版本不再被引用的分片會解除釘選
 */
export async function writeDocVersion(
  roomId: string,
  roomPath: string,
  filename: string,
  content: string,
  creator: { memberHash: string | null; name: string | null },
  editedBy: string | null
): Promise<TFileMetadata> {
  const bytes = new TextEncoder().encode(content);
  const { cids, algorithm } = await storeShards(bytes, filename);
  const existing = await readFileMetadata(roomPath, filename);
  const saved: TFileMetadata = {
    ...(existing ?? {}),
    filename,
    originalFileSize: bytes.length,
    mimeType: 'text/markdown',
    shards: cids,
    algorithm,
    allowDownload: existing ? existing.allowDownload !== false : true,
    uploadedAt: existing && typeof existing.uploadedAt === 'number' ? existing.uploadedAt : Date.now(),
    editedAt: Date.now(),
    editedBy,
    uploaderId: existing ? (existing.uploaderId ?? null) : uploaderIdFor(roomId, creator.memberHash),
    uploaderName: existing ? (existing.uploaderName ?? null) : creator.name,
  };
  await writeMetadataFile(metadataPathOf(roomPath, filename), saved);
  announceFile(roomId, saved, null);
  const previous = shardsOf(existing).filter(cid => !cids.includes(cid));
  if (previous.length) releaseShards(previous).catch(() => undefined);
  return saved;
}

// Info: (20261118 - Luphia) 解除不再被任何檔案引用的分片釘選
// Info: (20261214 - Luphia) 限制同時數量並加逾時：過去一次送出全部 pin/rm，會卡住 IPFS 節點上的上傳
const UNPIN_TIMEOUT_MS = 30 * 1000;
export async function releaseShards(shards: string[]) {
  const referenced = await collectReferencedCids();
  const releasable = [...new Set(shards)].filter(cid => !referenced.has(cid));
  let failed = 0;
  await Promise.all(
    releasable.map(cid =>
      withIpfsUnpinSlot(async () => {
        try {
          const res = await fetch(`${IPFS_API_URL}/api/v0/pin/rm?arg=${encodeURIComponent(cid)}`, { method: 'POST', signal: AbortSignal.timeout(UNPIN_TIMEOUT_MS) });
          // Info: (20261214 - Luphia) 已經不是釘選狀態 (not pinned) 視為完成
          if (!res.ok && !/not pinned/i.test(await res.text())) failed++;
        } catch {
          failed++;
        }
      })
    )
  );
  if (failed) console.warn(`[IPFS] ${failed} of ${releasable.length} shard(s) could not be unpinned`);
}

/**
 * Info: (20261203 - Luphia)
 * 寫入物件 metadata (S3 / MCP 介面)：權限與容量由呼叫端檢查；
 * 通知房間成員，並解除被覆寫的舊版本不再被引用的分片
 */
export async function commitObjectMetadata(roomId: string, roomPath: string, saved: TFileMetadata, previous: TFileMetadata | null) {
  if (!isValidFilename(saved.filename)) throw new Error('Invalid filename');
  await writeMetadataFile(metadataPathOf(roomPath, saved.filename), saved);
  announceFile(roomId, saved, null);
  notifyDocChangedElsewhere(roomId, saved.filename);
  const released = shardsOf(previous).filter(cid => !shardsOf(saved).includes(cid));
  if (released.length) releaseShards(released).catch(() => undefined);
}

const pendingDeletes = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Info: (20261106 - Luphia)
 * 刪除檔案 (上傳者或建立者)：先移到待刪除區並通知所有人，10 秒內可復原，之後才真正刪除並釋放分片
 */
export async function deleteFile(
  roomId: string,
  roomPath: string,
  config: IRoomConfig,
  memberHash: string | null,
  filename: string
): Promise<{ ok: true; undoUntil: number } | { ok: false; status: 'forbidden' | 'not_found'; message: string }> {
  const source = metadataPathOf(roomPath, filename);
  let metadata: TFileMetadata;
  try {
    metadata = JSON.parse(await fs.readFile(source, 'utf-8'));
  } catch {
    return { ok: false, status: 'not_found', message: 'File not found' };
  }
  const myId = uploaderIdFor(roomId, memberHash);
  // Info: (20261208 - Luphia) 服務房間沒有「上傳者可刪自己的檔案」：權限以目前的授權為準 (改為唯讀後不能再刪)
  const allowed = canManageFiles(config, memberHash) || (!isServiceRoom(config) && !!myId && metadata.uploaderId === myId);
  if (!allowed) return { ok: false, status: 'forbidden', message: 'Only the uploader or the room owner can delete this file' };

  const undoUntil = Date.now() + DELETE_UNDO_MS;
  await writeMetadataFile(trashPathOf(roomPath, filename), { ...metadata, deletedAt: Date.now(), undoUntil });
  await fs.rm(source, { force: true });
  invalidateRoomFiles();
  await pruneEmptyDirs(roomPath, source);
  announceFileRemoved(roomId, filename);
  notifyDocChangedElsewhere(roomId, filename);

  const key = `${roomId}/${filename}`;
  clearTimeout(pendingDeletes.get(key));
  pendingDeletes.set(
    key,
    setTimeout(() => {
      pendingDeletes.delete(key);
      finalizeDelete(roomPath, filename).catch(err => console.warn('[Room] Finalize delete failed:', err instanceof Error ? err.message : err));
    }, DELETE_UNDO_MS)
  );
  return { ok: true, undoUntil };
}

export async function restoreFile(
  roomId: string,
  roomPath: string,
  config: IRoomConfig,
  memberHash: string | null,
  filename: string
): Promise<{ ok: true; metadata: TFileMetadata } | { ok: false; status: 'forbidden' | 'not_found' | 'conflict'; message: string }> {
  const trashPath = trashPathOf(roomPath, filename);
  let metadata: TFileMetadata & { deletedAt?: number; undoUntil?: number };
  try {
    metadata = JSON.parse(await fs.readFile(trashPath, 'utf-8'));
  } catch {
    return { ok: false, status: 'not_found', message: 'Nothing to restore' };
  }
  const myId = uploaderIdFor(roomId, memberHash);
  // Info: (20261208 - Luphia) 服務房間沒有「上傳者可刪自己的檔案」：權限以目前的授權為準 (改為唯讀後不能再刪)
  const allowed = canManageFiles(config, memberHash) || (!isServiceRoom(config) && !!myId && metadata.uploaderId === myId);
  if (!allowed) return { ok: false, status: 'forbidden', message: 'Only the person who deleted this file can restore it' };
  if (await exists(metadataPathOf(roomPath, filename))) return { ok: false, status: 'conflict', message: 'A file with this name already exists' };

  const key = `${roomId}/${filename}`;
  clearTimeout(pendingDeletes.get(key));
  pendingDeletes.delete(key);

  const { deletedAt, undoUntil, ...restored } = metadata;
  void deletedAt;
  void undoUntil;
  await writeMetadataFile(metadataPathOf(roomPath, filename), restored);
  await fs.rm(trashPath, { force: true });
  await pruneEmptyDirs(path.join(roomPath, TRASH_DIR), trashPath);
  announceFile(roomId, restored, null);
  notifyDocChangedElsewhere(roomId, restored.filename);
  return { ok: true, metadata: restored };
}

/**
 * Info: (20261106 - Luphia)
 * 真正刪除：移除待刪除區的 metadata，並解除不再被任何檔案引用的分片釘選 (IPFS pin/rm)
 */
async function finalizeDelete(roomPath: string, filename: string) {
  const trashPath = trashPathOf(roomPath, filename);
  let metadata: TFileMetadata;
  try {
    metadata = JSON.parse(await fs.readFile(trashPath, 'utf-8'));
  } catch {
    return;
  }
  await fs.rm(trashPath, { force: true });
  await pruneEmptyDirs(path.join(roomPath, TRASH_DIR), trashPath);
  const shards = shardsOf(metadata);
  if (shards.length === 0) return;
  // Info: (20261106 - Luphia) 內容相同的分片 CID 相同 (例如全為 0 的填充分片)，仍被其他檔案使用時不可解除
  await releaseShards(shards);
}

// Info: (20261208 - Luphia) 房間內 (含待刪除區) 所有檔案引用的分片
export async function roomShardCids(roomPath: string): Promise<string[]> {
  const cids = new Set<string>();
  const files = [...(await walkMetadataFiles(roomPath)), ...(await walkMetadataFiles(path.join(roomPath, TRASH_DIR), false))];
  for (const file of files) {
    try {
      const metadata = JSON.parse(await fs.readFile(file, 'utf-8'));
      if (Array.isArray(metadata.shards)) metadata.shards.forEach((c: unknown) => typeof c === 'string' && cids.add(c));
    } catch {
      // Info: (20261208 - Luphia) ignore
    }
  }
  return [...cids];
}

async function collectReferencedCids(): Promise<Set<string>> {
  const cids = new Set<string>();
  let rooms: string[] = [];
  try {
    rooms = await fs.readdir(ROOM_BASE_DIR);
  } catch {
    return cids;
  }
  // Info: (20261208 - Luphia) 必須包含服務房間：否則一般房間刪檔時會解除服務房間仍在使用的相同分片
  for (const roomId of rooms) {
    if (!isStoredRoomId(roomId)) continue;
    const roomPath = roomPathOf(roomId);
    const files = [...(await walkMetadataFiles(roomPath)), ...(await walkMetadataFiles(path.join(roomPath, TRASH_DIR), false))];
    for (const file of files) {
      try {
        const metadata = JSON.parse(await fs.readFile(file, 'utf-8'));
        if (Array.isArray(metadata.shards)) metadata.shards.forEach((c: unknown) => typeof c === 'string' && cids.add(c));
      } catch {
        // Info: (20261106 - Luphia) ignore
      }
    }
  }
  return cids;
}

let lastCleanup = 0;

/**
 * Info: (20261106 - Luphia)
 * 定期清理 (最多每分鐘一次)：過期房間、超過 24 小時沒有檔案且沒人在線的房間、逾時未處理的待刪除檔案
 */
export async function cleanupRooms() {
  const now = Date.now();
  if (now - lastCleanup < CLEANUP_INTERVAL_MS) return;
  lastCleanup = now;
  let rooms: string[] = [];
  try {
    rooms = await fs.readdir(ROOM_BASE_DIR);
  } catch {
    return;
  }
  for (const roomId of rooms) {
    if (!isStoredRoomId(roomId)) continue;
    const roomPath = roomPathOf(roomId);
    try {
      const config = await readRoomConfig(roomPath);
      const expiresAt = config.expiration?.expiresAt;
      if (typeof expiresAt === 'number' && now > expiresAt) {
        closeRoom(roomId);
        endCall(roomId);
        await fs.rm(roomPath, { recursive: true, force: true });
        forgetRoomMessages(roomId);
        continue;
      }
      // Info: (20261106 - Luphia) 伺服器重啟後遺留的待刪除檔案
      for (const file of await walkMetadataFiles(path.join(roomPath, TRASH_DIR), false)) {
        try {
          const meta = JSON.parse(await fs.readFile(file, 'utf-8'));
          if (isValidFilename(meta.filename) && (typeof meta.undoUntil !== 'number' || now > meta.undoUntil + DELETE_UNDO_MS)) {
            await finalizeDelete(roomPath, meta.filename);
          }
        } catch {
          // Info: (20261106 - Luphia) ignore
        }
      }
      // Info: (20261208 - Luphia) 服務房間沒有期限，沒有檔案也保留，直到房主刪除
      if (isServiceRoom(config)) continue;
      const files = await listRoomFiles(roomPath);
      const created = config.createdAt ?? (await fs.stat(roomPath)).mtimeMs;
      if (files.length === 0 && onlineCount(roomId) === 0 && now - created > EMPTY_ROOM_TTL_MS) {
        endCall(roomId);
        await fs.rm(roomPath, { recursive: true, force: true });
        forgetRoomMessages(roomId);
      }
    } catch (err) {
      console.warn(`[Room] Cleanup failed for ${roomId}:`, err instanceof Error ? err.message : err);
    }
  }
}

/**
 * Info: (20261108 - Luphia)
 * 以 CAFECA 登入時，把這台瀏覽器 (匿名金鑰) 建立的房間與上傳的檔案併入帳戶：
 * 房主身分、檔案上傳者代號 (含待刪除區) 改為帳戶身分，並補上代稱
 */
export async function mergeMemberIntoAccount(keyHash: string, accountHash: string, handle: string | null) {
  if (keyHash === accountHash) return { rooms: 0, files: 0 };
  // Info: (20261203 - Luphia) 這台瀏覽器建立的存取金鑰 (S3 / MCP) 也改屬帳戶
  await reassignAccessKeys(keyHash, accountHash, handle).catch(err => console.warn('[Room] Merge access keys failed:', err instanceof Error ? err.message : err));
  let rooms = 0;
  let files = 0;
  let roomIds: string[] = [];
  try {
    roomIds = await fs.readdir(ROOM_BASE_DIR);
  } catch {
    return { rooms, files };
  }
  for (const roomId of roomIds) {
    if (!isStoredRoomId(roomId)) continue;
    const roomPath = roomPathOf(roomId);
    try {
      const config = await readRoomConfig(roomPath);
      if (config.ownerHash === keyHash) {
        await writeRoomConfig(roomPath, { ...config, ownerHash: accountHash });
        rooms += 1;
      }
      const oldId = uploaderIdFor(roomId, keyHash);
      const newId = uploaderIdFor(roomId, accountHash);
      const metadataFiles = [...(await walkMetadataFiles(roomPath)), ...(await walkMetadataFiles(path.join(roomPath, TRASH_DIR), false))];
      for (const file of metadataFiles) {
        const meta = JSON.parse(await fs.readFile(file, 'utf-8')) as TFileMetadata;
        if (meta.uploaderId !== oldId) continue;
        await fs.writeFile(file, JSON.stringify({ ...meta, uploaderId: newId, uploaderName: handle ?? meta.uploaderName ?? null }, null, 2));
        files += 1;
      }
    } catch (err) {
      console.warn(`[Room] Merge failed for ${roomId}:`, err instanceof Error ? err.message : err);
    }
  }
  return { rooms, files };
}

/**
 * Info: (20261208 - Luphia)
 * 刪除帳戶：房間裡這個身分上傳的檔案保留，但上傳者代號換成無法對應回帳戶的新代號、移除代稱；
 * 共筆文件的「最後編輯者」是這個代稱時也一併移除
 */
export async function anonymizeUploader(roomId: string, memberHash: string, replacementId: string, handle: string | null): Promise<number> {
  const oldId = uploaderIdFor(roomId, memberHash);
  if (!oldId) return 0;
  const roomPath = roomPathOf(roomId);
  const metadataFiles = [...(await walkMetadataFiles(roomPath)), ...(await walkMetadataFiles(path.join(roomPath, TRASH_DIR), false))];
  let files = 0;
  for (const file of metadataFiles) {
    try {
      const meta = JSON.parse(await fs.readFile(file, 'utf-8')) as TFileMetadata;
      const mine = meta.uploaderId === oldId;
      const edited = !!handle && meta.editedBy === `@${handle}`;
      if (!mine && !edited) continue;
      const next: TFileMetadata = { ...meta };
      if (mine) {
        next.uploaderId = replacementId;
        next.uploaderName = null;
      }
      if (edited) next.editedBy = null;
      await fs.writeFile(file, JSON.stringify(next, null, 2));
      files += 1;
    } catch (err) {
      console.warn(`[Room] Anonymize failed for ${file}:`, err instanceof Error ? err.message : err);
    }
  }
  if (files) invalidateRoomFiles();
  return files;
}

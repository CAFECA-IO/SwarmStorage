import { promises as fs } from 'fs';
import path from 'path';
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'crypto';
import { accountMemberHash, sessionFromHeaders } from '@/lib/auth_session';
import { keccak256, toUtf8Bytes } from 'ethers';
import { ApiCode } from '@/lib/status';
import { ROOM_DATA_DIR } from '@/lib/server_env';

/**
 * Info: (20261105 - Luphia)
 * 房間存取檢查 (伺服器端共用)：房間存在、未過期、密碼正確
 * Info: (20261106 - Luphia) 加入房間設定 (名稱、公開、上傳權限) 與成員身分 (瀏覽器金鑰的雜湊)
 */

// Info: (20261119 - Luphia) 房間資料目錄可由 ROOM_DATA_DIR 指定 (容器部署時掛 volume)
export const ROOM_BASE_DIR = ROOM_DATA_DIR;

export type TUploadPolicy = 'owner' | 'everyone';

export interface IRoomConfig {
  name?: string;
  // Info: (20261106 - Luphia) 是否出現在首頁清單；舊房間未設定時視為不公開
  listed?: boolean;
  // Info: (20261106 - Luphia) 誰可以上傳；舊房間未設定時視為所有人
  uploadPolicy?: TUploadPolicy;
  // Info: (20261106 - Luphia) 新上傳檔案預設是否允許下載
  allowDownload?: boolean;
  // Info: (20261106 - Luphia) 建立者瀏覽器金鑰的 SHA-256；舊房間沒有建立者
  ownerHash?: string;
  createdAt?: number;
  passwordHash?: string;
  expiration?: {
    expiresAt: number;
    setAt: number;
    minutes: number;
  };
  // Info: (20261120 - Luphia) 付費延長的方案：容量 (GB) 與有效期限
  plan?: { capacityGb: number; until: number };
  // Info: (20261120 - Luphia) 付費進房 (房主設定)
  paid?: IRoomPaidConfig;
  // Info: (20261208 - Luphia) 服務房間 (8 bytes hex 房號)：給外部服務用，沒有期限、不在網頁顯示、只有房主與授權的帳戶可讀
  kind?: 'service';
  readers?: IRoomReader[];
  // Info: (20261208 - Luphia) 服務房間建立者的 CAFECA 代稱 (授權對象看得到是誰分享的)
  ownerName?: string | null;
}

// Info: (20261208 - Luphia) 服務房間授權的 CAFECA 帳戶：read 只能讀；write 可上傳、覆寫、刪除檔案 (不能刪房間或改授權)
export type TRoomAccess = 'read' | 'write';
export interface IRoomReader {
  account: string;
  handle: string | null;
  addedAt: number;
  // Info: (20261208 - Luphia) 舊資料沒有此欄位時視為 read
  access?: TRoomAccess;
}

export interface IRoomPaidConfig {
  enabled: boolean;
  // Info: (20261120 - Luphia) 價格 (USD micro)
  price: number;
  // Info: (20261120 - Luphia) 房主的 Solana 收款地址 (已以簽章證明)
  payout: string | null;
  payoutVerifiedAt: number | null;
  ownerName: string | null;
  // Info: (20261120 - Luphia) 付款前可以看到檔名與大小；免費預覽的檔案
  previewNames: boolean;
  previewFiles: string[];
  lastSaleAt: number | null;
  // Info: (20261122 - Luphia) 建立房間時選擇收費、尚未完成設定 (延長 30 天、收款地址、開啟)
  setupPending?: boolean;
}

export type TRoomAccessResult =
  | { ok: true; roomPath: string; config: IRoomConfig; expiresAt: number | null; isOwner: boolean }
  | { ok: false; code: ApiCode; message: string };

// Info: (20261106 - Luphia) 一般房間 (6 位數)；網頁的路由只接受這種房號
export const isValidRoomId = (roomId: string): boolean => /^\d{6}$/.test(roomId);
// Info: (20261208 - Luphia) 服務房間 (8 bytes hex，16 字元小寫)：只有 S3 / MCP / 帳戶 API 與伺服器內部會用到
export const isServiceRoomId = (roomId: string): boolean => /^[0-9a-f]{16}$/.test(roomId);
// Info: (20261208 - Luphia) 房間目錄 (掃描、清理、分片引用) 包含兩種房間
export const isStoredRoomId = (roomId: string): boolean => isValidRoomId(roomId) || isServiceRoomId(roomId);
export const isServiceRoom = (config: IRoomConfig): boolean => config.kind === 'service';

/**
 * Info: (20261106 - Luphia)
 * 成員身分：瀏覽器產生的隨機金鑰 (64 字元 hex)，伺服器只保存其雜湊
 */
export const hashMemberKey = (key: string | null | undefined): string | null =>
  key && /^[0-9a-f]{64}$/i.test(key) ? createHash('sha256').update(key.toLowerCase()).digest('hex') : null;

/**
 * Info: (20261108 - Luphia)
 * 請求者的成員身分：以 CAFECA 登入時使用帳戶身分 (換裝置仍相同)，否則使用瀏覽器金鑰
 */
export const memberHashFromRequest = (headers: Headers): string | null => {
  const session = sessionFromHeaders(headers);
  return session ? accountMemberHash(session.account) : hashMemberKey(headers.get('x-member-key'));
};

// Info: (20261106 - Luphia) 每個房間各自的上傳者代號 (公開)，無法反推金鑰，也無法跨房間比對
export const uploaderIdFor = (roomId: string, memberHash: string | null): string | null =>
  memberHash ? createHash('sha256').update(`${roomId}:${memberHash}`).digest('hex').slice(0, 16) : null;

export const isRoomOwner = (config: IRoomConfig, memberHash: string | null): boolean =>
  !!config.ownerHash && !!memberHash && config.ownerHash === memberHash;

// Info: (20261208 - Luphia) 服務房間的授權：讀取 (任何授權) 與寫入 (access = write)
export const isRoomReader = (config: IRoomConfig, memberHash: string | null): boolean =>
  !!memberHash && (config.readers ?? []).some(r => accountMemberHash(r.account) === memberHash);

export const isRoomWriter = (config: IRoomConfig, memberHash: string | null): boolean =>
  !!memberHash && (config.readers ?? []).some(r => r.access === 'write' && accountMemberHash(r.account) === memberHash);

// Info: (20261208 - Luphia) 可以管理所有檔案 (覆寫、刪除他人上傳的檔案)：房主，或服務房間授權寫入的帳戶
export const canManageFiles = (config: IRoomConfig, memberHash: string | null): boolean =>
  isRoomOwner(config, memberHash) || (config.kind === 'service' && isRoomWriter(config, memberHash));

export const canUpload = (config: IRoomConfig, memberHash: string | null): boolean =>
  config.uploadPolicy !== 'owner' || canManageFiles(config, memberHash);

export const canReadRoom = (config: IRoomConfig, memberHash: string | null): boolean =>
  !isServiceRoom(config) || isRoomOwner(config, memberHash) || isRoomReader(config, memberHash);

/**
 * Info: (20261203 - Luphia)
 * 房間密碼：scrypt (每個房間隨機 salt)，格式 scrypt$N$r$p$<salt>$<hash>
 * 舊房間的密碼為未加鹽的 keccak256 (0x 開頭)：驗證成功時自動改存為 scrypt
 */
export const MIN_PASSWORD_LENGTH = 6;
export const MAX_PASSWORD_LENGTH = 128;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;

const scrypt = (password: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> =>
  new Promise((resolve, reject) => scryptCallback(password, salt, SCRYPT_KEYLEN, options, (err, key) => (err ? reject(err) : resolve(key))));

export const isValidNewPassword = (password: unknown): password is string =>
  typeof password === 'string' && password.length >= MIN_PASSWORD_LENGTH && password.length <= MAX_PASSWORD_LENGTH;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

const legacyHash = (password: string) => keccak256(toUtf8Bytes(password));

const equalStrings = (a: string, b: string) => {
  const x = Buffer.from(a, 'utf-8');
  const y = Buffer.from(b, 'utf-8');
  return x.length === y.length && timingSafeEqual(x, y);
};

async function verifyPassword(password: string, stored: string): Promise<{ ok: boolean; legacy: boolean }> {
  if (stored.startsWith('scrypt$')) {
    const [, n, r, p, salt, hash] = stored.split('$');
    const N = Number(n);
    const R = Number(r);
    const P = Number(p);
    if (!salt || !hash || !Number.isInteger(N) || !Number.isInteger(R) || !Number.isInteger(P) || N > 1 << 20) return { ok: false, legacy: false };
    const expected = Buffer.from(hash, 'base64url');
    const actual = await scrypt(password, Buffer.from(salt, 'base64url'), { N, r: R, p: P, maxmem: 256 * 1024 * 1024 });
    return { ok: actual.length === expected.length && timingSafeEqual(actual, expected), legacy: false };
  }
  return { ok: equalStrings(legacyHash(password), stored), legacy: true };
}

/**
 * Info: (20261203 - Luphia)
 * 驗證過的密碼快取 (只在記憶體，10 分鐘)：每個請求都會帶密碼，不必每次都計算 scrypt；
 * 房間被鎖定期間，已驗證過的人仍可繼續使用
 */
const VERIFIED_TTL_MS = 10 * 60 * 1000;
const MAX_VERIFIED = 10000;
const verified = new Map<string, number>();
const verifiedKey = (stored: string, password: string) => createHash('sha256').update(`${stored}\u0000${password}`).digest('hex');

function rememberVerified(key: string) {
  verified.delete(key);
  verified.set(key, Date.now() + VERIFIED_TTL_MS);
  while (verified.size > MAX_VERIFIED) verified.delete(verified.keys().next().value as string);
}

const isVerified = (key: string) => {
  const until = verified.get(key);
  if (until && until > Date.now()) return true;
  if (until) verified.delete(key);
  return false;
};

/**
 * Info: (20261203 - Luphia)
 * 密碼錯誤次數限制 (防止猜測)：同一來源對同一房間 15 分鐘 10 次、同一來源 1 小時 30 次 (跨房間)、
 * 同一房間 1 小時 100 次 (分散來源)；超過時拒絕新的嘗試，直到時間窗過去
 */
const LIMITS = {
  clientRoom: { max: 10, windowMs: 15 * 60 * 1000 },
  client: { max: 30, windowMs: 60 * 60 * 1000 },
  room: { max: 100, windowMs: 60 * 60 * 1000 },
};
const failures = new Map<string, number[]>();
let lastPrune = 0;

function recentFailures(key: string, windowMs: number, now: number): number[] {
  const list = (failures.get(key) ?? []).filter(t => now - t < windowMs);
  if (list.length) failures.set(key, list);
  else failures.delete(key);
  return list;
}

function pruneFailures(now: number) {
  if (now - lastPrune < 5 * 60 * 1000) return;
  lastPrune = now;
  for (const key of [...failures.keys()]) recentFailures(key, 60 * 60 * 1000, now);
}

function limitKeys(roomId: string, client: string | null) {
  const keys: [string, { max: number; windowMs: number }][] = [[`room:${roomId}`, LIMITS.room]];
  if (client) keys.push([`client:${client}:${roomId}`, LIMITS.clientRoom], [`client:${client}`, LIMITS.client]);
  return keys;
}

function retryAfterMinutes(roomId: string, client: string | null, now: number): number | null {
  let wait = 0;
  for (const [key, limit] of limitKeys(roomId, client)) {
    const list = recentFailures(key, limit.windowMs, now);
    if (list.length >= limit.max) wait = Math.max(wait, list[list.length - limit.max] + limit.windowMs - now);
  }
  return wait > 0 ? Math.max(1, Math.ceil(wait / 60000)) : null;
}

function recordFailure(roomId: string, client: string | null, now: number) {
  for (const [key, limit] of limitKeys(roomId, client)) {
    const list = recentFailures(key, limit.windowMs, now);
    list.push(now);
    failures.set(key, list);
  }
}

/**
 * Info: (20261203 - Luphia)
 * 請求來源 (限制猜密碼用)：反向代理提供的 X-Forwarded-For / X-Real-IP；沒有時為 null (只套用房間層級的限制)
 */
export const clientIdFrom = (headers: Headers): string | null => {
  const forwarded = headers.get('x-forwarded-for')?.split(',')[0].trim() || headers.get('x-real-ip')?.trim();
  return forwarded ? forwarded.slice(0, 64) : null;
};

async function upgradeLegacyPassword(roomPath: string, stored: string, password: string) {
  const next = await hashPassword(password);
  const config = await readRoomConfig(roomPath);
  if (config.passwordHash !== stored) return;
  await writeRoomConfig(roomPath, { ...config, passwordHash: next });
}

export async function readRoomConfig(roomPath: string): Promise<IRoomConfig> {
  try {
    return JSON.parse(await fs.readFile(path.join(roomPath, '_config.json'), 'utf-8')) as IRoomConfig;
  } catch {
    // Info: (20261105 - Luphia) 沒有設定檔或格式錯誤 = 無密碼、無到期時間
    return {};
  }
}

export async function writeRoomConfig(roomPath: string, config: IRoomConfig): Promise<void> {
  await fs.writeFile(path.join(roomPath, '_config.json'), JSON.stringify(config, null, 2));
}

/**
 * Info: (20261105 - Luphia)
 * @param password - 使用者提供的密碼 (null 表示未提供)
 * @param memberHash - 成員身分；房間建立者不需輸入密碼
 */
export async function checkRoomAccess(
  roomId: string,
  password: string | null,
  memberHash: string | null = null,
  client: string | null = null,
  options: { allowService?: boolean } = {}
): Promise<TRoomAccessResult> {
  // Info: (20261208 - Luphia) 服務房間只有指定 allowService 的呼叫端 (S3 / MCP / 分片下載) 可以開啟
  const service = isServiceRoomId(roomId);
  if (!isValidRoomId(roomId) && !(service && options.allowService)) {
    return { ok: false, code: ApiCode.VALIDATION_ERROR, message: 'Invalid room number' };
  }
  const roomPath = path.join(ROOM_BASE_DIR, roomId);
  try {
    await fs.access(roomPath);
  } catch {
    return { ok: false, code: ApiCode.NOT_FOUND, message: 'Room not found' };
  }

  const config = await readRoomConfig(roomPath);
  // Info: (20261208 - Luphia) 沒有讀取權時與房間不存在相同，不洩漏房號是否被使用
  if (service !== isServiceRoom(config) || !canReadRoom(config, memberHash)) {
    return { ok: false, code: ApiCode.NOT_FOUND, message: 'Room not found' };
  }
  const expiresAt = typeof config.expiration?.expiresAt === 'number' ? config.expiration.expiresAt : null;
  if (expiresAt !== null && Date.now() > expiresAt) {
    return { ok: false, code: ApiCode.NOT_FOUND, message: 'Room expired' };
  }

  const isOwner = isRoomOwner(config, memberHash);
  if (config.passwordHash && !isOwner) {
    if (!password) return { ok: false, code: ApiCode.UNAUTHORIZED, message: 'Password required' };
    if (password.length > MAX_PASSWORD_LENGTH) return { ok: false, code: ApiCode.UNAUTHORIZED, message: 'Invalid password' };
    const stored = config.passwordHash;
    const cacheKey = verifiedKey(stored, password);
    if (!isVerified(cacheKey)) {
      const now = Date.now();
      pruneFailures(now);
      const wait = retryAfterMinutes(roomId, client, now);
      if (wait !== null) {
        return { ok: false, code: ApiCode.RATE_LIMIT, message: `Too many wrong passwords. Try again in ${wait} minute${wait === 1 ? '' : 's'}.` };
      }
      const result = await verifyPassword(password, stored);
      if (!result.ok) {
        recordFailure(roomId, client, now);
        return { ok: false, code: ApiCode.UNAUTHORIZED, message: 'Invalid password' };
      }
      rememberVerified(cacheKey);
      if (result.legacy) upgradeLegacyPassword(roomPath, stored, password).catch(() => undefined);
    }
  }

  return { ok: true, roomPath, config, expiresAt, isOwner };
}

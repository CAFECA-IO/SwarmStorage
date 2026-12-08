import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { promises as fs, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { DROPHERE_DATA_DIR } from '@/lib/server_env';

/**
 * Info: (20261203 - Luphia)
 * 存取金鑰 (S3 相容介面與 MCP 介面共用)：
 * - 每把金鑰屬於一個成員身分 (CAFECA 帳戶或瀏覽器金鑰的雜湊)，權限與網頁版相同 (房主、上傳者)
 * - Access Key ID 為 20 字元 (DH 開頭)；Secret 由伺服器主金鑰以 HMAC 推導，不寫入磁碟，只在建立時顯示一次
 * - 主金鑰：ACCESS_KEY_SECRET，未設定時自動產生並存於 DROPHERE_DATA_DIR/access_key.secret (更換後所有金鑰失效)
 * - 金鑰清單存於 DROPHERE_DATA_DIR/access_keys.json (只有 ID、所屬身分、名稱與建立時間)
 * - MCP 使用 Bearer token：`<Access Key ID>.<Secret>`
 */

const KEYS_FILE = path.join(DROPHERE_DATA_DIR, 'access_keys.json');
const MASTER_FILE = path.join(DROPHERE_DATA_DIR, 'access_key.secret');
export const MAX_KEYS_PER_MEMBER = 10;
const MAX_KEY_NAME = 60;
const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ID_PATTERN = /^DH[A-Z2-7]{18}$/;

export interface IAccessKeyRecord {
  accessKeyId: string;
  memberHash: string;
  name: string;
  // Info: (20261203 - Luphia) 建立時的 CAFECA 代稱 (以金鑰上傳時作為上傳者名稱)
  handle: string | null;
  createdAt: number;
}

export interface IAccessKeyInfo {
  accessKeyId: string;
  name: string;
  createdAt: number;
}

export interface IAccessKeyCreated extends IAccessKeyInfo {
  secretAccessKey: string;
  mcpToken: string;
}

let cachedMaster: Buffer | null = null;

function masterKey(): Buffer {
  if (cachedMaster) return cachedMaster;
  const fromEnv = process.env.ACCESS_KEY_SECRET?.trim();
  if (fromEnv) {
    if (fromEnv.length < 32) throw new Error('ACCESS_KEY_SECRET must be at least 32 characters');
    cachedMaster = Buffer.from(fromEnv, 'utf-8');
    return cachedMaster;
  }
  try {
    const stored = readFileSync(MASTER_FILE, 'utf-8').trim();
    if (/^[0-9a-f]{64}$/.test(stored)) {
      cachedMaster = Buffer.from(stored, 'hex');
      return cachedMaster;
    }
  } catch {
    // Info: (20261203 - Luphia) 第一次使用：產生新的主金鑰
  }
  const created = randomBytes(32).toString('hex');
  mkdirSync(path.dirname(MASTER_FILE), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(MASTER_FILE, created, { mode: 0o600, flag: 'wx' });
    cachedMaster = Buffer.from(created, 'hex');
  } catch {
    cachedMaster = Buffer.from(readFileSync(MASTER_FILE, 'utf-8').trim(), 'hex');
  }
  return cachedMaster;
}

// Info: (20261203 - Luphia) Secret 長度 40 (與 AWS 相同)，只含 base64url 字元
const secretFor = (accessKeyId: string) => createHmac('sha256', masterKey()).update(`s3-secret:${accessKeyId}`).digest('base64url').slice(0, 40);

const newAccessKeyId = () => {
  const bytes = randomBytes(18);
  return `DH${Array.from(bytes, b => ID_ALPHABET[b & 31]).join('')}`;
};

let cache: { mtimeMs: number; records: IAccessKeyRecord[] } | null = null;

async function readRecords(): Promise<IAccessKeyRecord[]> {
  let mtimeMs = -1;
  try {
    mtimeMs = (await fs.stat(KEYS_FILE)).mtimeMs;
  } catch {
    return [];
  }
  if (cache && cache.mtimeMs === mtimeMs) return cache.records;
  try {
    const parsed = JSON.parse(await fs.readFile(KEYS_FILE, 'utf-8'));
    const records = Array.isArray(parsed) ? (parsed as IAccessKeyRecord[]).filter(r => r && ID_PATTERN.test(r.accessKeyId)) : [];
    cache = { mtimeMs, records };
    return records;
  } catch {
    return [];
  }
}

async function writeRecords(records: IAccessKeyRecord[]) {
  await fs.mkdir(path.dirname(KEYS_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${KEYS_FILE}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(records, null, 2), { mode: 0o600 });
  await fs.rename(tmp, KEYS_FILE);
  cache = null;
}

// Info: (20261203 - Luphia) 金鑰清單依序寫入
let queue: Promise<unknown> = Promise.resolve();
function withLock<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

const infoOf = (r: IAccessKeyRecord): IAccessKeyInfo => ({ accessKeyId: r.accessKeyId, name: r.name, createdAt: r.createdAt });

export async function listAccessKeys(memberHash: string): Promise<IAccessKeyInfo[]> {
  return (await readRecords()).filter(r => r.memberHash === memberHash).map(infoOf);
}

export async function createAccessKey(
  memberHash: string,
  name: unknown,
  handle: string | null
): Promise<IAccessKeyCreated | { error: string }> {
  return withLock(async () => {
    const records = await readRecords();
    if (records.filter(r => r.memberHash === memberHash).length >= MAX_KEYS_PER_MEMBER) {
      return { error: `You can have up to ${MAX_KEYS_PER_MEMBER} access keys. Revoke one first.` };
    }
    const label = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, MAX_KEY_NAME) : '';
    let accessKeyId = newAccessKeyId();
    while (records.some(r => r.accessKeyId === accessKeyId)) accessKeyId = newAccessKeyId();
    const record: IAccessKeyRecord = { accessKeyId, memberHash, name: label || 'Access key', handle, createdAt: Date.now() };
    await writeRecords([...records, record]);
    const secretAccessKey = secretFor(accessKeyId);
    return { ...infoOf(record), secretAccessKey, mcpToken: `${accessKeyId}.${secretAccessKey}` };
  });
}

export async function revokeAccessKey(memberHash: string, accessKeyId: string): Promise<boolean> {
  return (await revokeAccessKeys(memberHash, [accessKeyId])).length > 0;
}

/**
 * Info: (20261208 - Luphia)
 * 撤銷某個身分的金鑰：ids 為 null 時撤銷全部；紀錄直接移除 (不保留已撤銷狀態)
 * 回傳實際撤銷的金鑰 ID (呼叫端再以 revokeKeySessions 收回它們換到的聊天 / 串流 token)
 */
export async function revokeAccessKeys(memberHash: string, ids: string[] | null): Promise<string[]> {
  return withLock(async () => {
    const records = await readRecords();
    const wanted = ids ? new Set(ids) : null;
    const removed = records.filter(r => r.memberHash === memberHash && (!wanted || wanted.has(r.accessKeyId))).map(r => r.accessKeyId);
    if (removed.length === 0) return [];
    const gone = new Set(removed);
    await writeRecords(records.filter(r => !gone.has(r.accessKeyId)));
    return removed;
  });
}

// Info: (20261203 - Luphia) S3 簽章驗證用：取得金鑰的所屬身分與 Secret (已撤銷或不存在時為 null)
export async function resolveAccessKey(accessKeyId: string): Promise<{ record: IAccessKeyRecord; secret: string } | null> {
  if (!ID_PATTERN.test(accessKeyId)) return null;
  const record = (await readRecords()).find(r => r.accessKeyId === accessKeyId);
  return record ? { record, secret: secretFor(accessKeyId) } : null;
}

// Info: (20261203 - Luphia) MCP Bearer token：`<Access Key ID>.<Secret>`
export async function resolveBearerToken(token: string): Promise<IAccessKeyRecord | null> {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const resolved = await resolveAccessKey(token.slice(0, dot));
  if (!resolved) return null;
  const given = Buffer.from(token.slice(dot + 1), 'utf-8');
  const expected = Buffer.from(resolved.secret, 'utf-8');
  return given.length === expected.length && timingSafeEqual(given, expected) ? resolved.record : null;
}

// Info: (20261203 - Luphia) 以 CAFECA 登入時，瀏覽器身分的金鑰改屬帳戶 (與房間、檔案一起合併)
export async function reassignAccessKeys(fromHash: string, toHash: string, handle: string | null): Promise<number> {
  return withLock(async () => {
    const records = await readRecords();
    let moved = 0;
    const next = records.map(r => {
      if (r.memberHash !== fromHash) return r;
      moved += 1;
      return { ...r, memberHash: toHash, handle: handle ?? r.handle };
    });
    if (moved) await writeRecords(next);
    return moved;
  });
}

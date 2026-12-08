import { promises as fs } from 'fs';
import path from 'path';
import { accountMemberHash, type ISession } from '@/lib/auth_session';
import { DROPHERE_DATA_DIR } from '@/lib/server_env';

/**
 * Info: (20261208 - Luphia)
 * 曾以 CAFECA 登入過的帳戶 (DROPHERE_DATA_DIR/accounts.json)：
 * - 判斷某個成員身分雜湊是否為 CAFECA 帳戶 (存取金鑰只記雜湊，無法反推)
 * - 授權服務房間讀取時，可用 @代稱 找到帳戶 (只限曾在 DropHere 登入並提供代稱的人)
 * - 每次登入、或帶 session 呼叫帳戶相關 API 時更新
 */

const ACCOUNTS_FILE = path.join(DROPHERE_DATA_DIR, 'accounts.json');

export interface IAccountRecord {
  account: string;
  handle: string | null;
  firstSeen: number;
  lastSeen: number;
}

// Info: (20261208 - Luphia) 依檔案修改時間重新讀取：S3 (Pages Router) 與其他路由分開打包，刪除帳戶後各自都要看到
let cache: { mtimeMs: number; records: Record<string, IAccountRecord> } | null = null;
let writing: Promise<unknown> = Promise.resolve();

async function load(): Promise<Record<string, IAccountRecord>> {
  let mtimeMs = -1;
  try {
    mtimeMs = (await fs.stat(ACCOUNTS_FILE)).mtimeMs;
  } catch {
    // Info: (20261208 - Luphia) 還沒有檔案
  }
  if (cache && cache.mtimeMs === mtimeMs) return cache.records;
  let records: Record<string, IAccountRecord> = {};
  try {
    const parsed = JSON.parse(await fs.readFile(ACCOUNTS_FILE, 'utf-8'));
    records = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    records = {};
  }
  cache = { mtimeMs, records };
  return records;
}

async function save(records: Record<string, IAccountRecord>) {
  await fs.mkdir(path.dirname(ACCOUNTS_FILE), { recursive: true });
  const tmp = `${ACCOUNTS_FILE}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(records, null, 2));
  await fs.rename(tmp, ACCOUNTS_FILE);
  cache = null;
}

// Info: (20261208 - Luphia) 刪除帳戶：移除帳戶紀錄 (之後無法再以 @代稱 找到)
export async function forgetAccount(memberHash: string): Promise<IAccountRecord | null> {
  let removed: IAccountRecord | null = null;
  const task = async () => {
    const records = { ...(await load()) };
    removed = records[memberHash] ?? null;
    if (!removed) return;
    delete records[memberHash];
    await save(records);
  };
  writing = writing.then(task, task);
  await writing;
  return removed;
}

// Info: (20261208 - Luphia) 一小時內看過且代稱沒變就不重寫檔案
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;

export async function rememberAccount(session: Pick<ISession, 'account' | 'handle'> | null): Promise<void> {
  if (!session) return;
  const task = async () => {
    const records = await load();
    const hash = accountMemberHash(session.account);
    const now = Date.now();
    const existing = records[hash];
    const handle = session.handle ?? existing?.handle ?? null;
    if (existing && existing.handle === handle && now - existing.lastSeen < TOUCH_INTERVAL_MS) return;
    records[hash] = { account: session.account.toLowerCase(), handle, firstSeen: existing?.firstSeen ?? now, lastSeen: now };
    await save(records);
  };
  writing = writing.then(task, task);
  await writing.catch(err => console.warn('[Accounts] Save failed:', err instanceof Error ? err.message : err));
}

export async function accountOf(memberHash: string | null): Promise<IAccountRecord | null> {
  if (!memberHash) return null;
  return (await load())[memberHash] ?? null;
}

export const isAccountMember = async (memberHash: string | null) => !!(await accountOf(memberHash));

/**
 * Info: (20261208 - Luphia)
 * 由使用者輸入找帳戶：0x 開頭 40 hex 的身分合約地址 (不需曾登入) 或 @代稱 (需曾登入並提供代稱)
 */
export async function resolveAccount(input: unknown): Promise<{ account: string; handle: string | null } | null> {
  if (typeof input !== 'string') return null;
  const text = input.trim().toLowerCase();
  if (/^0x[0-9a-f]{40}$/.test(text)) {
    const known = (await load())[accountMemberHash(text)];
    return { account: text, handle: known?.handle ?? null };
  }
  const handle = text.replace(/^@/, '');
  if (!/^[a-z0-9_]{3,20}$/.test(handle)) return null;
  const found = Object.values(await load())
    .filter(r => r.handle === handle)
    .sort((a, b) => b.lastSeen - a.lastSeen)[0];
  return found ? { account: found.account, handle: found.handle } : null;
}

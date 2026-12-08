import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import {
  ROOM_BASE_DIR,
  isRoomOwner,
  isRoomReader,
  isRoomWriter,
  isServiceRoom,
  isServiceRoomId,
  readRoomConfig,
  uploaderIdFor,
  writeRoomConfig,
  type IRoomConfig,
  type IRoomReader,
  type TRoomAccess,
} from '@/lib/room_access';
import { listRoomFiles, releaseShards, roomShardCids, sanitizeRoomName, invalidateRoomFiles } from '@/lib/room_store';
import { closeRoom, revokeChatMembers } from '@/lib/chat_hub';
import { endCall, getCallConfig, moderateCall } from '@/lib/call_service';
import { forgetRoomMessages } from '@/lib/chat_store';
import { listUploads, removeUpload } from '@/lib/s3_multipart';
import { withRoomLock } from '@/lib/room_paid';
import { GB } from '@/lib/pay_plans';
import { accountMemberHash } from '@/lib/auth_session';
import { resolveAccount } from '@/lib/accounts';
import { refreshMember, refreshRoomMembers } from '@/lib/room_inbox';

/**
 * Info: (20261208 - Luphia)
 * 服務房間 (給外部服務透過 S3 / MCP / API 使用)：
 * - 房號為 8 bytes 隨機 hex (16 字元小寫)，可由建立者指定；只有 CAFECA 帳戶能建立 (由呼叫端檢查)
 * - 沒有保存期限，房主主動刪除；不在首頁清單與房間頁出現 (網頁路由只接受 6 位數房號)
 * - 房主可授權指定的 CAFECA 帳戶讀取或寫入 (寫入 = 上傳、覆寫、刪除檔案；刪房間與授權只限房主)，其他人一律視為不存在
 * - 容量以帳戶計算：所有服務房間合計 SERVICE_ROOM_QUOTA_GB (預設 10 GB)，最多 SERVICE_ROOM_MAX 個 (預設 100)
 */

export const SERVICE_ROOM_QUOTA_GB = Math.max(1, Number(process.env.SERVICE_ROOM_QUOTA_GB) || 10);
export const SERVICE_ROOM_MAX = Math.max(1, Number(process.env.SERVICE_ROOM_MAX) || 100);
export const MAX_ROOM_READERS = 50;
export const serviceQuotaBytes = () => SERVICE_ROOM_QUOTA_GB * GB;

const roomPathOf = (roomId: string) => path.join(ROOM_BASE_DIR, roomId);

export interface IServiceRoomSummary {
  id: string;
  name: string;
  owner: boolean;
  // Info: (20261208 - Luphia) 請求者在這個房間的權限
  access: 'owner' | TRoomAccess;
  ownerName: string | null;
  fileCount: number;
  usedBytes: number;
  createdAt: number | null;
  lastWriteAt: number | null;
  // Info: (20261208 - Luphia) 只有房主看得到授權名單
  readers: IRoomReader[] | null;
}

interface IServiceRoomEntry {
  id: string;
  roomPath: string;
  config: IRoomConfig;
}

async function allServiceRooms(): Promise<IServiceRoomEntry[]> {
  let entries: string[] = [];
  try {
    entries = await fs.readdir(ROOM_BASE_DIR);
  } catch {
    return [];
  }
  const rooms: IServiceRoomEntry[] = [];
  for (const id of entries) {
    if (!isServiceRoomId(id)) continue;
    const roomPath = roomPathOf(id);
    const config = await readRoomConfig(roomPath);
    if (isServiceRoom(config)) rooms.push({ id, roomPath, config });
  }
  return rooms;
}

const fileTime = (f: Record<string, unknown>) =>
  [f.editedAt, f.uploadedAt, f.repairedAt].reduce<number>((max, t) => (typeof t === 'number' && t > max ? t : max), 0);

async function summaryOf(entry: IServiceRoomEntry, memberHash: string): Promise<IServiceRoomSummary> {
  const files = await listRoomFiles(entry.roomPath);
  const owner = isRoomOwner(entry.config, memberHash);
  const lastWriteAt = files.reduce((max, f) => Math.max(max, fileTime(f)), 0);
  return {
    id: entry.id,
    name: entry.config.name?.trim() || entry.id,
    owner,
    access: owner ? 'owner' : isRoomWriter(entry.config, memberHash) ? 'write' : 'read',
    ownerName: entry.config.ownerName ?? null,
    fileCount: files.length,
    usedBytes: files.reduce((sum, f) => sum + (typeof f.originalFileSize === 'number' ? f.originalFileSize : 0), 0),
    createdAt: entry.config.createdAt ?? null,
    lastWriteAt: lastWriteAt || null,
    readers: owner ? (entry.config.readers ?? []).map(r => ({ ...r, access: r.access ?? 'read' })) : null,
  };
}

// Info: (20261208 - Luphia) 自己的服務房間與別人授權給自己讀取的服務房間
export async function listServiceRooms(memberHash: string | null): Promise<{ owned: IServiceRoomSummary[]; shared: IServiceRoomSummary[] }> {
  if (!memberHash) return { owned: [], shared: [] };
  const owned: IServiceRoomSummary[] = [];
  const shared: IServiceRoomSummary[] = [];
  for (const entry of await allServiceRooms()) {
    if (isRoomOwner(entry.config, memberHash)) owned.push(await summaryOf(entry, memberHash));
    else if (isRoomReader(entry.config, memberHash)) shared.push(await summaryOf(entry, memberHash));
  }
  const byCreated = (a: IServiceRoomSummary, b: IServiceRoomSummary) => (a.createdAt ?? 0) - (b.createdAt ?? 0);
  return { owned: owned.sort(byCreated), shared: shared.sort(byCreated) };
}

// Info: (20261208 - Luphia) 帳戶的服務房間用量 (可排除某個房間的某個檔案：覆寫時舊檔不算)
export async function serviceUsedBytes(ownerHash: string): Promise<{ rooms: number; usedBytes: number }> {
  let rooms = 0;
  let usedBytes = 0;
  for (const entry of await allServiceRooms()) {
    if (entry.config.ownerHash !== ownerHash) continue;
    rooms += 1;
    for (const f of await listRoomFiles(entry.roomPath)) usedBytes += typeof f.originalFileSize === 'number' ? f.originalFileSize : 0;
  }
  return { rooms, usedBytes };
}

export type TServiceError = { error: string; code: 'invalid' | 'taken' | 'owned' | 'limit' | 'not_found' | 'not_empty' };

/**
 * Info: (20261208 - Luphia)
 * 建立服務房間：id 未指定時隨機產生；指定時須為 16 字元小寫 hex 且未被使用
 */
export async function createServiceRoom(options: { ownerHash: string; ownerName: string | null; name?: unknown; id?: unknown }): Promise<{ id: string } | TServiceError> {
  let wanted: string | null = null;
  if (options.id !== undefined && options.id !== null && options.id !== '') {
    wanted = typeof options.id === 'string' ? options.id.trim().toLowerCase() : '';
    if (!isServiceRoomId(wanted)) return { error: 'The room ID must be 16 hexadecimal characters (8 bytes), for example a3f09c1e5b7d2048', code: 'invalid' };
  }
  // Info: (20261208 - Luphia) 指定的房號已存在時先回報 (S3 重複建立自己的 bucket 應回 BucketAlreadyOwnedByYou，而非數量上限)
  if (wanted) {
    const existing = await readRoomConfig(roomPathOf(wanted));
    if (isServiceRoom(existing) && existing.ownerHash === options.ownerHash) return { error: 'You already own this room', code: 'owned' };
  }
  const { rooms } = await serviceUsedBytes(options.ownerHash);
  if (rooms >= SERVICE_ROOM_MAX) return { error: `You can have up to ${SERVICE_ROOM_MAX} service rooms. Delete one first.`, code: 'limit' };

  await fs.mkdir(ROOM_BASE_DIR, { recursive: true });
  for (let attempt = 0; attempt < (wanted ? 1 : 20); attempt++) {
    const id = wanted ?? randomBytes(8).toString('hex');
    const roomPath = roomPathOf(id);
    try {
      await fs.mkdir(roomPath);
    } catch {
      if (!wanted) continue;
      const existing = await readRoomConfig(roomPath);
      if (isServiceRoom(existing) && existing.ownerHash === options.ownerHash) return { error: 'You already own this room', code: 'owned' };
      return { error: 'This room ID is taken', code: 'taken' };
    }
    const config: IRoomConfig = {
      kind: 'service',
      name: sanitizeRoomName(options.name) || undefined,
      listed: false,
      uploadPolicy: 'owner',
      allowDownload: true,
      ownerHash: options.ownerHash,
      ownerName: options.ownerName,
      createdAt: Date.now(),
      readers: [],
    };
    await writeRoomConfig(roomPath, config);
    await refreshMember(options.ownerHash).catch(() => undefined);
    return { id };
  }
  return { error: 'Failed to generate a unique room ID', code: 'invalid' };
}

async function ownedServiceRoom(roomId: string, memberHash: string): Promise<IServiceRoomEntry | null> {
  if (!isServiceRoomId(roomId)) return null;
  const roomPath = roomPathOf(roomId);
  const config = await readRoomConfig(roomPath);
  if (!isServiceRoom(config) || !isRoomOwner(config, memberHash)) return null;
  return { id: roomId, roomPath, config };
}

export async function getOwnedServiceRoom(roomId: string, memberHash: string): Promise<IServiceRoomSummary | null> {
  const entry = await ownedServiceRoom(roomId, memberHash);
  return entry ? summaryOf(entry, memberHash) : null;
}

/**
 * Info: (20261208 - Luphia)
 * 刪除服務房間 (不可復原)：取消進行中的分段上傳、移除目錄，再解除不再被任何房間引用的分片釘選
 * requireEmpty：S3 DeleteBucket 的語意 (有檔案時拒絕)
 */
export async function deleteServiceRoom(roomId: string, memberHash: string, requireEmpty = false): Promise<{ ok: true; files: number } | TServiceError> {
  return withRoomLock(roomId, async () => {
    const entry = await ownedServiceRoom(roomId, memberHash);
    if (!entry) return { error: 'Room not found', code: 'not_found' as const };
    const files = await listRoomFiles(entry.roomPath);
    if (requireEmpty && files.length > 0) return { error: 'The room you tried to delete is not empty', code: 'not_empty' as const };
    const cids = await roomShardCids(entry.roomPath);
    for (const upload of await listUploads(roomId)) await removeUpload(upload.uploadId).catch(() => undefined);
    closeRoom(roomId);
    await endCall(roomId).catch(() => undefined);
    await fs.rm(entry.roomPath, { recursive: true, force: true });
    invalidateRoomFiles();
    forgetRoomMessages(roomId);
    // Info: (20261208 - Luphia) 目錄移除後才解除釘選，否則自己的檔案仍算在引用中
    if (cids.length) await releaseShards(cids).catch(err => console.warn('[Service Room] Release shards failed:', err instanceof Error ? err.message : err));
    console.log(`[Service Room] Deleted ${roomId} (${files.length} files)`);
    // Info: (20261208 - Luphia) 收件匣：房間從所有人的清單移除
    await refreshRoomMembers(roomId).catch(() => undefined);
    return { ok: true as const, files: files.length };
  });
}

/**
 * Info: (20261208 - Luphia)
 * 更新服務房間：名稱、授權讀取的帳戶 (新增 / 移除；以 0x 地址或曾登入的 @代稱 指定)
 */
export async function updateServiceRoom(
  roomId: string,
  memberHash: string,
  patch: { name?: unknown; addReaders?: unknown; addWriters?: unknown; removeReaders?: unknown }
): Promise<IServiceRoomSummary | TServiceError> {
  return withRoomLock(roomId, async () => {
    const entry = await ownedServiceRoom(roomId, memberHash);
    if (!entry) return { error: 'Room not found', code: 'not_found' as const };
    const next: IRoomConfig = { ...entry.config, readers: (entry.config.readers ?? []).map(r => ({ ...r })) };
    if (patch.name !== undefined) next.name = sanitizeRoomName(patch.name) || undefined;

    const list = (value: unknown) => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);
    for (const input of list(patch.removeReaders)) {
      const found = await resolveAccount(input);
      const target = found?.account ?? (typeof input === 'string' ? input.trim().toLowerCase() : '');
      next.readers = next.readers!.filter(r => r.account !== target && (!found || r.account !== found.account));
    }
    // Info: (20261208 - Luphia) 已在名單中的帳戶再加入時改為新的權限 (read ↔ write)
    const additions: [unknown, TRoomAccess][] = [...list(patch.addReaders).map(i => [i, 'read'] as [unknown, TRoomAccess]), ...list(patch.addWriters).map(i => [i, 'write'] as [unknown, TRoomAccess])];
    for (const [input, access] of additions) {
      const found = await resolveAccount(input);
      if (!found) {
        return {
          error: `Unknown CAFECA account: ${String(input).slice(0, 64)}. Use the 0x account address, or the @handle of someone who has signed in to DropHere.`,
          code: 'invalid' as const,
        };
      }
      if (accountMemberHash(found.account) === memberHash) return { error: 'You already own this room', code: 'invalid' as const };
      const existing = next.readers!.find(r => r.account === found.account);
      if (existing) {
        existing.handle = found.handle ?? existing.handle;
        existing.access = access;
      } else next.readers!.push({ account: found.account, handle: found.handle, addedAt: Date.now(), access });
    }
    if (next.readers!.length > MAX_ROOM_READERS) return { error: `A room can be shared with up to ${MAX_ROOM_READERS} accounts`, code: 'limit' as const };
    await writeRoomConfig(entry.roomPath, next);
    // Info: (20261208 - Luphia) 取消授權的帳戶立即離開聊天 (與通話：之後無法再取得入場憑證)
    revokeChatMembers(roomId, hash => isRoomOwner(next, hash) || isRoomReader(next, hash));
    // Info: (20261208 - Luphia) 收件匣：新授權的帳戶加入、取消授權的帳戶移除
    const changed = [...(entry.config.readers ?? []), ...next.readers!].map(r => accountMemberHash(r.account));
    await refreshRoomMembers(roomId, changed).catch(() => undefined);
    const callConfig = getCallConfig();
    const removed = (entry.config.readers ?? []).filter(r => !next.readers!.some(n => n.account === r.account));
    if (callConfig) {
      for (const r of removed) {
        const identity = uploaderIdFor(roomId, accountMemberHash(r.account));
        if (identity) moderateCall(callConfig, roomId, identity, 'remove').catch(() => undefined);
      }
    }
    return summaryOf({ ...entry, config: next }, memberHash);
  });
}

import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { accountMemberHash, markAccountDeleted } from '@/lib/auth_session';
import { forgetAccount } from '@/lib/accounts';
import { revokeChatMembers, revokeChatTokensWhere } from '@/lib/chat_hub';
import { anonymizeAuthor } from '@/lib/chat_store';
import { kickFromCalls, revokeKeys } from '@/lib/key_revocation';
import { forgetInboxMember, refreshRoomMembers, revokeInboxWhere } from '@/lib/room_inbox';
import { withRoomLock } from '@/lib/room_paid';
import { ROOM_BASE_DIR, isRoomOwner, isRoomReader, isServiceRoom, isStoredRoomId, readRoomConfig, uploaderIdFor, writeRoomConfig } from '@/lib/room_access';
import { anonymizeUploader } from '@/lib/room_store';
import { listUploads, removeUpload } from '@/lib/s3_multipart';
import { deleteServiceRoom } from '@/lib/service_rooms';
import { forgetTraffic } from '@/lib/traffic';
import { DROPHERE_DATA_DIR } from '@/lib/server_env';

/**
 * Info: (20261208 - Luphia)
 * 刪除 CAFECA 帳戶在 DropHere 的一切 (不可復原)：
 * 1. 記入已刪除帳戶：刪除前簽發的網站登入一律失效；之後以同一地址重新登入視為全新的帳戶
 * 2. 撤銷全部存取金鑰，作廢聊天 token、收件匣串流 token，關閉即時連線並請他離開通話
 * 3. 他的 CAFECA Room 立即刪除 (含檔案、聊天、通話)
 * 4. 別人的 CAFECA Room：從授權名單移除
 * 5. 留在其他房間的訊息與檔案保留，但改為已刪除的使用者 (代號換新、移除代稱)
 * 6. 他擁有的一般房間：不再有房主 (到期後照常清除)；付費房停止新的銷售，帳務紀錄保留、移除代稱
 * 7. 他在付費房的購買：進房權限移除 (重新登入後可用付款錢包恢復)，銷售紀錄保留、移除買家代稱
 * 8. 收件匣、傳輸量、通知、帳戶紀錄刪除
 * 同一帳戶重複刪除不會出錯 (CAFECA 重試時用)
 */

export const DELETED_USER_NAME = 'Deleted user';

export interface IAccountDeletionResult {
  account: string;
  keys: number;
  serviceRooms: number;
  sharedRoomsLeft: number;
  ownedRoomsReleased: number;
  files: number;
  messages: number;
  purchases: number;
}

const running = new Map<string, Promise<IAccountDeletionResult>>();

export function deleteAccount(account: string): Promise<IAccountDeletionResult> {
  const key = account.toLowerCase();
  let task = running.get(key);
  if (!task) {
    task = run(key).finally(() => running.delete(key));
    running.set(key, task);
  }
  return task;
}

async function run(account: string): Promise<IAccountDeletionResult> {
  const hash = accountMemberHash(account);
  const result: IAccountDeletionResult = { account, keys: 0, serviceRooms: 0, sharedRoomsLeft: 0, ownedRoomsReleased: 0, files: 0, messages: 0, purchases: 0 };

  // Info: (20261208 - Luphia) 先擋住登入與金鑰，之後的清理過程中不會再有新的寫入
  markAccountDeleted(account);
  result.keys = (await revokeKeys(hash, null)).length;
  kickFromCalls(revokeChatTokensWhere(token => token.memberHash === hash, 'This account was deleted'));
  revokeInboxWhere(entry => entry.memberHash === hash);

  let roomIds: string[] = [];
  try {
    roomIds = (await fs.readdir(ROOM_BASE_DIR)).filter(isStoredRoomId);
  } catch {
    roomIds = [];
  }
  const handle = (await forgetAccount(hash))?.handle ?? null;

  for (const roomId of roomIds) {
    const roomPath = path.join(ROOM_BASE_DIR, roomId);
    try {
      const config = await readRoomConfig(roomPath);
      if (isServiceRoom(config) && isRoomOwner(config, hash)) {
        const deleted = await deleteServiceRoom(roomId, hash, false);
        if ('ok' in deleted) result.serviceRooms += 1;
        continue;
      }
      if (isServiceRoom(config) && isRoomReader(config, hash)) {
        await withRoomLock(roomId, async () => {
          const current = await readRoomConfig(roomPath);
          const next = { ...current, readers: (current.readers ?? []).filter(r => r.account !== account) };
          await writeRoomConfig(roomPath, next);
          revokeChatMembers(roomId, h => isRoomOwner(next, h) || isRoomReader(next, h));
        });
        await refreshRoomMembers(roomId, [hash]).catch(() => undefined);
        result.sharedRoomsLeft += 1;
      }
      if (!isServiceRoom(config) && isRoomOwner(config, hash)) {
        await withRoomLock(roomId, async () => {
          const current = await readRoomConfig(roomPath);
          const next = { ...current };
          delete next.ownerHash;
          // Info: (20261208 - Luphia) 收款地址屬於已刪除的帳戶：不再販售；已購買的人照常進房
          if (next.paid) next.paid = { ...next.paid, ownerName: null, payout: null, payoutVerifiedAt: null };
          await writeRoomConfig(roomPath, next);
        });
        result.ownedRoomsReleased += 1;
      }
      // Info: (20261208 - Luphia) 每個房間各自的新代號：同一人的訊息仍會歸在一起，但無法再對應回帳戶
      const replacementId = randomBytes(8).toString('hex');
      result.files += await anonymizeUploader(roomId, hash, replacementId, handle);
      const authorId = uploaderIdFor(roomId, hash);
      if (authorId) result.messages += await anonymizeAuthor(roomId, authorId, { authorId: replacementId, nickname: DELETED_USER_NAME });
      result.purchases += await forgetPurchase(roomId, roomPath, hash);
      for (const upload of await listUploads(roomId).catch(() => [])) {
        if (upload.memberHash === hash) await removeUpload(upload.uploadId).catch(() => undefined);
      }
    } catch (err) {
      console.warn(`[Account] Delete: room ${roomId} failed:`, err instanceof Error ? err.message : err);
    }
  }

  await forgetInboxMember(hash).catch(() => undefined);
  await forgetTraffic(hash).catch(() => undefined);
  await fs.rm(path.join(DROPHERE_DATA_DIR, 'owners', `${hash}.json`), { force: true }).catch(() => undefined);
  console.log(`[Account] Deleted ${account}:`, JSON.stringify({ ...result, account: undefined }));
  return result;
}

// Info: (20261208 - Luphia) 付費房：移除這個身分的進房權限；銷售紀錄保留，只移除買家代稱
async function forgetPurchase(roomId: string, roomPath: string, hash: string): Promise<number> {
  const dir = path.join(roomPath, '.pay');
  const accessFile = path.join(dir, 'access.json');
  return withRoomLock(roomId, async () => {
    let access: { members?: Record<string, { signature: string | null }> };
    try {
      access = JSON.parse(await fs.readFile(accessFile, 'utf-8'));
    } catch {
      return 0;
    }
    const record = access.members?.[hash];
    if (!record) return 0;
    delete access.members![hash];
    await writeJson(accessFile, access);
    if (record.signature) {
      const salesFile = path.join(dir, 'sales.json');
      try {
        const sales = JSON.parse(await fs.readFile(salesFile, 'utf-8')) as { signature: string; buyerName: string | null }[];
        if (sales.some(s => s.signature === record.signature && s.buyerName)) {
          await writeJson(salesFile, sales.map(s => (s.signature === record.signature ? { ...s, buyerName: null } : s)));
        }
      } catch {
        // Info: (20261208 - Luphia) 沒有銷售紀錄
      }
    }
    return 1;
  });
}

async function writeJson(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.rename(tmp, file);
}
